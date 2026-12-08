# Second opinion area biaya layanan tamu K1-K5 (27 Nov)

Architect Opus segar xhigh (pengganti Codex). Diff 35ef66add^1..11e4ef305 di int/rc2. Baca saja.

**Hasil: GAGAL. 0 P1, 2 P2, 3 P3.**

## P2
1. Biaya bisa terhitung uang tagihan dan bisa di-refund. Contoh: tamu pilih VA BCA, lunas pakai QRIS, VA lama dibayar telat. Parkir benar (= tagihan), tapi net allocated dan batas refund kode = biaya (harus 0). Sebab: `payment.service.ts:3441` parkir `charged - fee - allocatable`, lalu `least(evidence - funds, amount_idr)` = `allocatable + fee` (`payment-net-allocated-sql.ts:39`, `payment-admin.service.ts:114-118,302`). Biaya bisa di-refund manual; cek kecukupan `qr-order-consumers.ts:895`, `bill-split.service.ts:590` bisa tertutup sampai sebesar biaya.
2. Tidak ada kunci harga saat kode dibuat: `createGuestPaymentInputSchema` (`packages/shared/src/qr-order/guest.ts:338`) dan `createIntentCore` (`payment.service.ts:1429`) tidak membawa total yang dilihat tamu; tarif/sisa berubah setelah konfirmasi = biaya baru tanpa ditolak; Duitku terbuka sendiri 600 ms (`gateway-opening.tsx:255`).

## P3
1. `guestFeeWithheldOf` (`payment.service.ts:1965`) hanya menahan biaya bila dibayar persis `charged`; bayar ganda di atasnya diparkir utuh termasuk biaya.
2. `guest_fee_shortfall` hanya bila `guest_fee > 0` (`payment-settlement-import.service.ts:577`); kode tarif 0 yang kena MDR lolos tanpa kasus.
3. 0544 menulis ulang tabel tanpa `lock_timeout`.

## Lolos
PB1/service charge/bagi hasil/laporan/kas shift dari order+tender; jurnal seimbang, tanpa dobel; webhook dan settlement pakai `charged`; kutipan Duitku <= +1 rupiah; kunci kanal hanya kanal itu, QRIS aman; edge tidak bisa terbitkan VA/e-wallet; batas biaya hanya platform read_write; audit aman; 0544/0545 aman data lama.

## Belum dicek
UI web rinci (termasuk payment link ws05), refund oleh Duitku sendiri, alur persetujuan shortfall sampai selesai, e2e.

## Keputusan CTO (27 Nov)
- P2-1: ganti cap dengan pengurangan biaya sekali: `greatest(least(evidence - funds - guest_fee_idr, amount_idr), 0)` di `payment-net-allocated-sql.ts`, `refundableBalance`, `qrSaleInUseOfIntent`. Test gagal-dulu di `payment-guest-fee-1272-k1-db.test.ts`: VA berbiaya dibayar telat setelah QRIS lunas -> net 0, batas refund 0, parkir = tagihan; plus regresi jalur lunas, bayar ganda pas/di atas charged, parkir unsettled, mismatch, overpayment, alokasi sebagian.
- P2-2: `expectedChargedIdr` wajib untuk metode berbiaya di kontrak tamu (QR order), payment link ws05, dan POS; server tolak 409 `FEE_CHANGED` (pakai pesan "Biaya layanan pembayaran berubah..." yang ada) bila beda; web kembali ke layar konfirmasi dengan harga baru. QRIS/tanpa biaya: boleh kosong. Test API + e2e.
- P3-1: tahan biaya bila bayar >= charged (bukan hanya persis); yang diparkir = bayar - biaya; test.
- P3-2: diterima. Tarif 0 = outlet menanggung MDR seperti sebelum K1 (beban gateway biasa, terlihat di settlement). Catat di desain §6.
- P3-3: diterima; runbook rilis: jalankan 0544 jam sepi dengan `SET lock_timeout` di sesi migrasi. Catat di runbook.
- Engineer Sonnet; re-review architect yang sama.

## Re-review (27 Nov, diff 11e4ef305..08228a8e0, xhigh)

GAGAL. 0 P1, 1 P2, 3 P3. Tertutup: VA telat sesudah QRIS (net 0, batas refund 0), DP telat parkir sebesar tagihan, FEE_CHANGED di QR order/split/link/POS (field hilang, harga di bawah/atas kutipan ditolak, tarif berubah antara cek dan buat kode dihitung ulang dan ditolak), P3-1 tidak menahan dua kali per pembayaran.

1. P2 `payment.service.ts:2798` `refreshIntent`: kode baru berbiaya dibuat tanpa `expectedChargedIdr`; halaman link refresh sendiri (`ws05-payment/components/payment-page.tsx:82`) lalu membuka Duitku 600 ms kemudian (`link-gateway.tsx:60-62`). Tamu bisa diarahkan ke harga baru tanpa melihatnya.
2. P3-a `order-recovery-charge-payment.ts:358` (skema `packages/shared/src/qr-order/guest.ts:445`): VA tebusan selisih tanpa kunci harga.
3. P3-b `payment-net-allocated-sql.ts:21`, `payment-admin.service.ts:116-119`: net dan batas refund mengurangi biaya sekali, padahal tiap bayar >= charged menahan biaya sendiri. Kode telat dibayar dua kali: net = biaya, biaya bisa direfund.
4. P3-c `payment.service.ts:1280`: replay idempotency key mengembalikan kode lama sebelum cek harga.

Belum dicek: e2e, refresh di alur QR order, alur persetujuan shortfall.

### Keputusan CTO (27 Nov)

- P2: `refreshIntent` meneruskan `expectedChargedIdr: current.chargedIdr` dan `requireExpectedCharged: true` bila intent lama berbiaya. Bila tarif berubah: 409 `FEE_CHANGED`, halaman link berhenti (tidak auto-buka Duitku) dan menampilkan harga baru + tombol lanjut. Test gagal-dulu API + web.
- P3-a: `requireExpectedCharged: true` di VA tebusan; tanpa field, metode berbiaya ditolak 409, QRIS tetap jalan. Test.
- P3-b: kurangi `guest_fee_idr × count(bukti dengan amount_idr >= charged_idr)` di net-allocated SQL, `refundableBalance`, dan `qrSaleInUseOfIntent`; sama persis dengan aturan tahan P3-1. Test gagal-dulu: kode telat dibayar dua kali, batas refund = tagihan saja (biaya dua kali tertahan).
- P3-c: replay dengan `expectedChargedIdr` berbeda dari `existing.chargedIdr` → 409 `FEE_CHANGED`. Test.
- Re-review: architect yang sama, diff perbaikan saja. Lalu shortfall + refresh QR order ikut dicek.

## Re-review 2 (27 Nov, diff 08228a8e0..e39f8f310, xhigh)

GAGAL sempit. P3-a, P3-b (biaya dikurangi per bukti >= charged, sama dengan aturan tahan di `:2060`, `:3372`, `:3465`), P3-c, refresh alur QR order, dan alur persetujuan shortfall LULUS.

- P2 sisa `payment.service.ts:2826`: kunci harga refresh hanya bila kode lama berbiaya; kode fee 0 yang di-refresh sesudah biaya menyala (flag production dinyalakan, tarif kanal baru) terbit berbiaya tanpa 409, lalu link auto-buka Duitku.
- Keputusan CTO: `refreshIntent` selalu `requireExpectedCharged: true`; expected hanya bila kode lama berbiaya. Test: refresh fee 0 → kini berbiaya = 409, QRIS tetap jalan.
- Catatan: menutup kasus shortfall tidak memaksa tarif dibetulkan; kasus baru akan mengunci lagi bila terulang.

## Re-review 3 (27 Nov, diff e39f8f310..756dd21a0)

LULUS (0 P1, 0 P2). `refreshIntent` selalu minta total yang dilihat; kode fee 0 yang kini berbiaya ditolak 409 sebelum gateway. Digabung int/rc2 eeea81fcf, gate hijau (API 170, web 49, tsc, e2e mock 33).
