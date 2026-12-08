# Review K K2 legend-osqou.57 (settlement charged_idr + guest_fee_shortfall)

Cabang `ws/1272-fee-k2`, diff 35ef66add..8644074ed. Reviewer: architect Opus xhigh. Baca saja.

**Hasil: GAGAL. 0 P1, 2 P2, 3 P3.**

## Aman
- Semua pencocokan settlement Duitku pakai `charged_idr` (`payment-settlement-import.service.ts:307,519,524,542,598,672`).
- Intent tanpa biaya identik (charged = amount, g = 0 tidak membuka kasus).
- Shortfall memblokir emit (`payment-settlement-emit.service.ts:391`); setelah disetujui jurnal settlement mencatat beban gateway MDR - g, terlihat. Tutup kasus tidak memposting jurnal.
- QRIS/tunai/EDC tidak bisa terkunci (CHECK 0544 + `withoutLocked` hanya metode berbiaya).
- 0545: CHECK ada, tanpa FK, prevId 0544, RLS outlet. Akses `payment.reconcile` per outlet + rantai persetujuan. Gagal-dulu 928efd2ce.

## P2
1. `payment-guest-fee-lock.ts:24` (dari `payment-duitku.ts:169`): kunci tidak tenant-wide; tamu jalan di konteks outlet dan RLS outlet di tabel kasus (`0032_outlet_rls.sql:139`). Shortfall outlet A tidak menyembunyikan kanal di outlet B. Fix: baca kunci di `establishScopedTenantContext(context.tenant, { kind: "tenant" })`, hanya kode kanal; test konteks outlet B.
2. `payment-settlement-import.service.ts:581`: `line.amountIdr >= line.feeIdr` membuat shortfall hilang diam-diam bila fee > nominal baris (skema `packages/shared/src/payment/admin.ts:730-734` tidak menolak).

## P3
1. `payment-duitku.ts:169`: baca kunci gagal = seluruh loader gagal (QRIS ikut hilang).
2. `payment-guest-fee-lock.ts:18`: `CARD_CODE = "VC"` duplikat `payment-duitku.ts:67`.
3. Belum ada test ujung-ke-ujung `defaultLoader` dengan flag nyala (kanal hilang + `createIntent` menolak).

## Belum dicek
Typecheck, test DB, `db:generate` kosong; `kind` di web `mock.ts:1011`; isi `openLateFundsCorrection`; apakah fee settlement Duitku termasuk PPN (desain §6: bila ya, semua baris shortfall, wajib dibuktikan di sandbox sebelum flag nyala).

## Keputusan CTO (27 Nov)
- P2-1: perbaiki seperti saran (baca kunci di konteks tenant, hanya kode kanal), test outlet B gagal-dulu.
- P2-2: tolak impor 422 `SETTLEMENT_FEE_EXCEEDS_AMOUNT` (pesan Indonesia, sebut baris) untuk baris yang cocok ke intent berbiaya dengan fee > nominal; test gagal-dulu. Data seperti itu anomali, harus dilihat manusia, bukan dilewati.
- P3-1: baca kunci gagal = buang semua kanal berbiaya (log warn), QRIS tetap tampil; test.
- P3-2: ekspor satu konstanta.
- P3-3: tambah test `defaultLoader` flag nyala.
- PPN fee settlement: syarat sebelum flag nyala (C1 sandbox), dicatat di bead osqou.57; tidak menahan merge karena flag kosong.
- Perbaikan: engineer Sonnet; re-review architect yang sama, diff perbaikan saja.

## Re-review K (27 Nov, diff 8644074ed..da442d728)
LULUS. P2-1/P2-2/P3-1..3 tertutup tanpa regresi uang; baca kunci konteks tenant hanya mengembalikan kode kanal. P3 baru: gagal-dulu dan fix dalam satu commit; CTO terima dari log engineer (P2-1, P2-2, P3-1 merah di kode lama).
