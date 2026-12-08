# Biaya Duitku ditanggung tamu (C2b, legend-osqou.4)

Dasar: kode `legend-rc1` int/rc2 afba767f4, 27 Nov 2026. Status: rancangan, belum ada kode.

## 0. Gerbang legal (keputusan founder, sebelum flag nyala)
PBI 23/6/PBI/2021 Pasal 52(1): "Penyedia Barang dan/atau Jasa dilarang mengenakan biaya tambahan (surcharge) kepada Pengguna Jasa atas biaya yang dikenakan oleh PJP". Teks tidak menyebut instrumen, jadi berlaku juga untuk e-wallet dan VA, bukan hanya QRIS. Ayat (2): PJP (Duitku) wajib memastikan merchant patuh, jadi ada risiko kerja sama diputus. Kutipan dari sumber sekunder; teks resmi belum dicek.
Pilihan untuk founder: (a) tetap bebankan ke tamu setelah ada izin tertulis Duitku dan pendapat hukum; (b) outlet menanggung MDR VA/e-wallet; (c) VA/e-wallet di web tamu tetap terkunci, tamu pakai QRIS. Sampai dijawab, keadaan produksi = (c): `DUITKU_ENABLED_METHODS` tanpa va/ewallet, `DUITKU_GUEST_FEE_METHODS` kosong.

**Keputusan founder (27 Nov):** "E wallet dan VA ditanggung oleh tamu. Ini umum nanti masukan saja ke biaya layanan." Jadi pilihan (a) tanpa menunggu izin tertulis; risiko Pasal 52 diterima founder. Turunan keputusan CTO:
- Label tamu, struk, dan layar kasir: "Biaya layanan" (baris terpisah, hanya muncul saat e-wallet/VA dipilih). Bukan bagian "Service charge" zona: tidak masuk dasar PB1/PBJT dan tidak ikut bagi hasil service charge staf, supaya outlet tidak membayar pajak atas biaya ini.
- Data tetap `guest_fee_idr` terpisah (bukan digabung ke `service_charge`), jadi bisa dimatikan per metode lewat `DUITKU_GUEST_FEE_METHODS` bila Duitku keberatan.
- **Keputusan founder (27 Nov malam):**
  1. Label baris biaya tamu: "Biaya layanan pembayaran" di semua layar dan struk; "Biaya layanan" tetap milik service charge outlet.
  2. Layar konfirmasi biaya sebelum halaman Duitku (hanya metode berbiaya; QRIS langsung) disetujui.
  3. Biaya tanpa PPN dulu (PPN atas penggantian biaya untuk outlet PKP ditunda sampai ada pendapat pajak).
  4. Akses sandbox Duitku (bukti PPN di fee settlement, §6) baru setelah domain + VPS ada. Sampai itu flag tetap kosong.
- Menyalakan flag di production tetap ikut gerbang rilis founder. Saran sebelum nyala: cek perjanjian merchant Duitku soal biaya ke pelanggan.

## 1. Sumber angka biaya
- Pilihan: tarif per kanal di config integrasi Duitku (`guestFees: { <kode kanal>: { bps, flatIdr } }`, skema strict di `packages/shared/src/platform/integrations.ts`). Server menghitung. Kuotasi Duitku hanya dipakai untuk memeriksa.
- Pemeriksaan saat buat pembayaran: `createIntent` Duitku sudah memanggil `getpaymentmethod` pada nominal yang ditagih (`payment-duitku.ts:468`), jadi tidak ada panggilan tambahan. Diterima bila `q <= g` dan `g - q <= 1` (q = `totalFee` kanal itu, g = biaya kita). Selain itu ditolak 409 `FEE_CHANGED`, tidak ada intent, peringatan ke ops.
- Kenapa bukan kuotasi saja: biaya persen dihitung dari nominal kotor, jadi perlu 3-6 panggilan per daftar metode dan total bisa berubah antara daftar dan bayar.
- Gagal tertutup: Duitku tidak menjawab berarti metode disembunyikan (perilaku sekarang). Kanal tanpa tarif disembunyikan. Tarif di atas batas `maxFeeBps_<method>`/`maxFeeFlatIdr_<method>` (C4a) ditolak saat disimpan. Tidak pernah biaya 0 diam-diam.

## 2. Aturan nominal
- B = tagihan (porsi outlet, PAY-01). `fee(x) = ceil(x*bps/10000) + flatIdr`. g = bilangan bulat terkecil >= 0 dengan `fee(B+g) <= g` (rumus tertutup lalu koreksi ±1, hitung dengan BigInt). Duitku `paymentAmount = B + g`.
- Ini gross-up: MDR dihitung dari nominal kotor, jadi bersih ke outlet >= B. Selisih sistematis r²·B tertutup.
- MDR nyata > g (Duitku mengubah tarif antara buat dan settlement): kasus rekonsiliasi `guest_fee_shortfall`, kanal dikunci otomatis sampai tarif dibetulkan, klaim ke Duitku (melanggar kuotasinya sendiri). Legend menalangi selisih = keputusan founder. Tidak ada buffer yang membebani tamu lebih.
- Pengaturan dashboard Duitku "biaya ditanggung pelanggan" harus mati. Inquiry sudah menolak nominal yang berbeda (`payment-duitku-wire.ts:270`). Apakah pengaturan itu ada di Duitku: belum dicek.

## 3. Data dan pembukuan (migrasi 0544)
- `payment_intents`: `guest_fee_idr` (default 0), `gateway_fee_quote_idr` (nullable), dan `charged_idr` GENERATED = `amount_idr + guest_fee_idr`.
- CHECK: `guest_fee_idr = 0` bila method = qris, atau provider <> duitku, atau method di luar (va, ewallet, card).
- `fee_idr` lama tidak disentuh (tidak ada yang menulis; fixture terlihat seperti MDR, maknanya belum dicek).
- `amount_idr` tetap = tagihan. Semua yang berhadapan dengan gateway pindah ke `charged_idr`: `payment.service.ts` createIntentCore (:1393), assertStrictAmount (:2271), lebih bayar/selisih (:1947, :2434, :2865, :3824); `payment-duitku-webhook.service.ts:389,:572`; pencocokan settlement `payment-settlement-import.service.ts:297,:507,:629-667`. Titik yang terlewat gagal sebagai AMOUNT_MISMATCH (uang diparkir, tidak hilang).
- Alokasi (`payment.service.ts:3355-3359`): `unallocated = max(0, received - guest_fee - allocatable)`. Biaya tidak pernah jadi "overpayment".
- Jurnal `payment.paid` (`accounting-auto-journal-amounts.ts:3025`, angka dari baris intent): Dr gateway_clearing `received`; Cr customer_deposit `received - guestFee`; Cr gateway_fee_expense `guestFee` (kontra biaya, tanpa akun baru). Aturan settlement tidak berubah, jadi bersihnya = MDR - guestFee = 0. Baris bernilai nol dilewati: perlu test. Payload event dapat `guestFeeIdr` opsional untuk jejak.
- Biaya bukan pendapatan dan bukan bagian pesanan. PB1/PBJT tidak dihitung atas biaya (total order tidak berubah). PPN atas penggantian biaya untuk outlet PKP: belum dicek (konsultan pajak).
- Struk (`pos-receipt-document.ts`) dan web: baris terpisah "Biaya layanan". Laporan: metrik `payment_fee` per metode dari `guest_fee_idr` (`metric-sources/payments-tax.ts`).
- DTO: skema baru `guestPaymentChannelSchema` (tambah `guestFeeIdr`, `totalIdr`) hanya untuk opsi tamu (`qr-order/guest.ts`, `payment/index.ts`); `paymentChannelSchema` tidak diubah. Intent tamu: `amountIdr` + `guestFeeIdr` + `chargedIdr` dengan refine jumlah.

## 4. Refund
- Batas refund tetap `amount_idr`, jadi biaya tidak dikembalikan (Duitku tidak mengembalikan MDR). Bayar ganda: biaya ikut habis, yang dikembalikan hanya porsi tagihan.
- Keputusan founder: bila outlet yang salah (batal, stok habis), apakah biaya dikembalikan (outlet rugi sebesar MDR)? Teks "biaya layanan tidak dikembalikan" di layar bayar juga perlu persetujuan founder.

- Keputusan founder (27 Nov, "Tidak dikembalikan"): biaya layanan tidak dikembalikan dalam semua kasus refund, termasuk salah outlet, karena Duitku tidak mengembalikan MDR. Layar bayar menampilkan "Biaya layanan tidak dikembalikan bila pesanan dibatalkan."

## 5. QRIS
Biaya tamu QRIS = 0 di kode (tarif tidak pernah dibaca) dan dijamin CHECK DB. Dasarnya Pasal 52 di atas dan penegasan BI bahwa MDR QRIS ditanggung merchant.

## 6. Rekonsiliasi C4
- Baris settlement: gross = `charged_idr`, fee = MDR, net = gross - MDR. Net >= B jika dan hanya jika MDR <= guest_fee.
- Cocokkan `line.amountIdr` dengan `charged_idr`. Batas biaya C4a tetap. Cek baru per baris: `line.fee > intent.guest_fee_idr` membuka kasus `guest_fee_shortfall` dan mengunci kanal.
- Second opinion 27 Nov P3-2 (diterima): kasus `guest_fee_shortfall` hanya untuk kode dengan `guest_fee_idr > 0`. Kode tarif 0 (flag mati, kanal tanpa tarif) tetap kena MDR seperti sebelum K1: outlet menanggung beban gateway biasa, terlihat di jurnal settlement, bukan kasus.
- Apakah fee di settlement Duitku sama dengan `totalFee` (termasuk PPN atau tidak): belum dicek. Wajib dibuktikan per metode di sandbox (C1) sebelum flag nyala.

## 7. Kartu kerja
- K0 founder: gerbang legal §0 dan refund §4.
- K1 server (Opus, tingkat K uang, review architect xhigh). Migrasi 0544. Berkas: `db/schema/payment.ts`, `services/payment-guest-fee.ts` (baru, fungsi murni), `payment.service.ts`, `payment-duitku.ts`, `payment-gateway.ts` (`guestFeeIdr` di request, `feeQuoteIdr` di hasil), `payment-duitku-webhook.service.ts`, `payment-gateway-select.ts`, `qr-order-payment.ts`, `accounting-auto-journal-amounts.ts`, `packages/shared/src/accounting/posting-rules.ts`, `packages/shared/src/payment/index.ts`, `packages/shared/src/qr-order/guest.ts`, `config/env.ts` (`DUITKU_GUEST_FEE_METHODS`, bawaan kosong).
- K2 rekonsiliasi: `payment-settlement-import.service.ts`, `payment-settlement-emit.service.ts`, `packages/shared/src/payment/admin.ts`.
- K3 web C2b: `ws05-payment/components/{method-picker,bill-card,payment-page}.tsx`, `ws03-qr-order/components/cart/{payment-methods,price-breakdown,online-pay-page}.tsx`, katalog i18n, screenshot 390/1280.
- K4 kasir C3c: `pos-order-payment.ts`, `pos-payment-options.service.ts`, layar pelanggan, `pos-receipt-document.ts`. Tender tercatat = tagihan. `createIntent` dipakai bersama, jadi biaya otomatis ikut di kasir: K4 wajib selesai sebelum flag nyala.
- K5 config: `duitkuConfigSchema` + form `ws05-duitku-credentials` (tarif <= batas C4a).
- Urutan: K1, lalu K2/K3/K5 paralel, lalu K4, lalu second-opinion Codex xhigh, lalu flag nyala (setelah K0 dijawab).
- Test bukti "outlet tidak rugi" (gagal dulu):
  - property test bps 0..500, flat 0..10.000, B 1..10^9: `charged - fee(charged) >= B` dan g minimal;
  - QRIS dengan tarif terisi tetap biaya 0, dan insert langsung ke DB ditolak CHECK;
  - kuotasi > g: tidak ada intent;
  - Duitku mati: metode tersembunyi, bukan biaya 0;
  - callback = charged: lunas, alokasi = B, tanpa dana tak teralokasi;
  - callback = B: AMOUNT_MISMATCH dan ditahan;
  - jurnal Dr = Cr; setelah settlement bersih >= B;
  - refund maksimal B;
  - settlement fee > g membuka kasus dan mengunci kanal;
  - isolasi tenant/outlet.

Sumber: PBI 23/6/PBI/2021 (bi.go.id), MDR QRIS (bi.go.id), kutipan Pasal 52 via veritask.ai (sekunder).
