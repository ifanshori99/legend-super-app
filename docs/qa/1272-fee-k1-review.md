# Review K K1 biaya layanan tamu (legend-osqou.56)

Cabang `ws/1272-fee-k1`, diff 9bd7c4807..c3dca231b. Architect Opus xhigh, baca saja.

**Hasil: LULUS bersyarat. 0 P1, 2 P2, 3 P3.**

Aman: gross-up g terkecil, outlet >= B, tamu <= 1 rupiah di atas kuotasi Duitku (test properti). `charged_idr` di create, webhook, assertStrictAmount, lunas, bayar ganda, mismatch, orphan. Jurnal payment.paid/funds_unallocated sesuai §3 (biaya di luar pendapatan/PB1). Refund dibatasi amount_idr (`payment-admin.service.ts:114-119`). Kutipan opsi bayar aman IDOR, server baca tagihan sendiri, create hitung ulang. 0544 tanpa FK baru, CHECK + generated cocok snapshot. Flag kosong = perilaku lama.

## P2
1. `payment-net-allocated-sql.ts:18` dan `payment-admin.service.ts:296-300`: net teralokasi = bukti - dana tak teralokasi = B+g untuk intent berbiaya. Pengaman longgar sebesar g: refund provider r <= g tak terdeteksi (`qr-order-consumers.ts:898`), `payerIntentOf` salah pilih (`:560`), cek total bagian (`accounting-auto-journal-amounts.ts:1765`). Outlet bisa rugi sampai g. Fix: `greatest(least(bukti - dana, intent.amount_idr) - refund provider, 0)`.
2. Pencocokan settlement masih `amountIdr` (`payment-settlement-import.service.ts:297,507,512,530,557,630,667`). Lingkup K2; wajib sebelum flag nyala.

## P3
1. `payment-duitku.ts:557`: cek kuotasi `q <= g` hanya bila g > 0; tarif 0 salah konfigurasi lolos.
2. Komentar 0544 "no row rewritten" salah: kolom generated STORED menulis ulang tabel + kunci eksklusif. Betulkan + catat di runbook rilis.
3. `payment.service.ts:434`: cek ketersediaan metode pakai B, bukan B+g.

## Keputusan CTO (27 Nov)
- P2-1: perbaiki di cabang ini, test DB gagal-dulu: intent berbiaya + refund provider r <= g terbaca kurang bayar; intent tanpa biaya hasil sama persis.
- P2-2: syarat K2 (legend-osqou.57), dicatat di bead; flag `DUITKU_GUEST_FEE_METHODS` tetap kosong di production sampai K2 + K4 masuk (gerbang rilis).
- P3-1: cek kuotasi selalu untuk metode ber-flag. P3-2: betulkan komentar + baris di docs/deploy/runbook-founder.md. P3-3: pakai B+g.
- Engineer Sonnet. Re-review architect yang sama, diff perbaikan saja.

## Re-review K (27 Nov, diff c3dca231b..3a7cd7588)

LULUS, tanpa regresi uang. `guestFeeBillCapSql` membatasi net teralokasi ke amount_idr (bayar sekali B, ganda B, refund r <= g -> B-r; test DB); intent tanpa biaya NULL -> hasil sama persis. P3-1..3 tertutup. Celah dikenal (VA/e-wallet tanpa kanal dicek di B) gagal tertutup di createIntent: diterima. P2-2 tetap syarat K2. P3 baru: bukti gagal-dulu tidak terlihat di git (satu commit); CTO terima berdasarkan log engineer (net 149.287 vs 144.375 sebelum fix).
