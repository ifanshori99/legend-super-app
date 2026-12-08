# Review K: ws/1272-c4b (legend-osqou.8, settlement Duitku CSV + daftar + MFA)

Reviewer: architect (Opus), 27 Nov 2026. Diff `origin/int/rc2...ws/1272-c4b` (8 commit, 35 file). Baca kode saja, test tidak dijalankan.

Hasil: LULUS, 0 P1, 0 P2, 5 P3

## Aman

- Urutan cek benar di kedua jalur impor. Route: `byOutlet("payment.reconcile")`. Service `importChecked`: izin di outlet, lalu `MFA_REQUIRED`, baru `readInput()` membaca CSV (`payment-settlement-import.service.ts:381-392`). JSON dan CSV sama-sama lewat `importChecked`, tidak ada pemanggil lain. Replay idempotensi baru jalan setelah MFA. Test mencakup tanpa MFA, tanpa izin, outlet lain, dan tenant lain, semuanya tanpa `rowErrors`.
- Angka: `/^\d{1,15}$/` menolak titik, koma, minus, desimal, dan "Rp". Amount minimal 1. Fee 0 sampai amount (`payment-settlement-csv-parse.ts:48-53,105-111`). Total dijumlah di server, lalu `importSettlementInputSchema` memeriksa ulang gross = jumlah baris, fee = jumlah fee, net = gross - fee, dan safe integer. Browser tidak bisa mengirim total (schema strict, ada test).
- Satu baris rusak menolak seluruh berkas. Duplikat dalam berkas ditolak. Kolom lain ditolak, jadi kolom nomor kartu tidak bisa masuk. Galat hanya berisi nomor baris dan kode, tanpa isi. Tidak ada log baru. Idempotensi hanya menyimpan fingerprint.
- Impor ulang: hash isi sama dianggap replay (ada test). Isi beda dengan nomor laporan sama ditolak 409. `matchedElsewhere` dan unique index intent mencegah satu pembayaran dilunasi dua kali. Pencocokan memfilter tenant, outlet, provider `duitku`, dan status paid.
- Daftar: tenant + outlet difilter di SQL di dalam `withTenant` (RLS), izin dicek per outlet, cursor palsu dijawab 422, `importedBy` tidak ikut keluar.
- Body: csv maksimal 90.000 karakter di bawah batas JSON 100 kB. Tidak ada migrasi. Halaman web dijaga `edcReconciliationGuard`, angka diambil dari server, mock hanya aktif dengan `VITE_API_MOCK`.

## P1

Tidak ada.

## P2

Tidak ada.

## P3

1. Cursor daftar memotong mikrodetik (`payment-settlement-import.service.ts:900,952`). `created_at` diisi `defaultNow()` (mikrodetik), sedangkan cursor memakai `toISOString()` (milidetik). Dua laporan satu outlet dalam milidetik yang sama bisa terlewat di batas halaman. Kemungkinannya sangat kecil. Fix: isi `createdAt: now` saat insert, atau bandingkan `date_trunc('milliseconds', created_at)`. Pola yang sama ada di `payment-admin-funds.service.ts:219`, jadi buat bead terpisah.
2. Komentar menyebut "fresh second factor" (`payment-settlement-import.service.ts:390`, `packages/shared/src/payment/admin.ts:1256,1266`, `settlement-import-page.tsx:5`). Kenyataannya `sessionMfaVerifiedAt` menerima MFA dari kapan saja selama sesi hidup, sama seperti X2. Keputusan CTO "MFA nyata" sudah terpenuhi. Fix: ubah kata-katanya. Kalau CTO ingin MFA yang benar-benar baru, pakai `requireTenantStepUpMfa({ maxAgeMinutes })` seperti payout (15 menit).
3. Panel rekonsiliasi langsung memakai outlet pertama dan tidak ada pilihan "Semua outlet" (`reconciliation-panel.tsx:78-80`). Finance tingkat tenant tidak lagi melihat kasus terbuka di outlet lain secara langsung, jadi selisih bisa terlewat. Fix: tambah opsi "Semua outlet" (`outletId` undefined) untuk pemegang izin tingkat tenant.
4. Ada pola N+1 (`payment-settlement-import.service.ts:941`): `countsOf` menjalankan 2 query per baris, sampai `PAGE_LIMIT_MAX` baris. Fix: satu query `GROUP BY settlement_id` dengan `IN (...)`.
5. Cek ukuran di web menghitung karakter, bukan byte (`settlement-lib.ts:21`). Berkas yang banyak memakai huruf non-ASCII bisa lolos cek 90.000 karakter tapi melewati 100 kB, lalu dapat pesan umum 413. Fix: cek `new Blob([csv]).size` atau `file.size` sebelum dikirim.

## Keputusan CTO (27 Nov)

Merge. P3-2 komentar diperbaiki, P3-3 kasus kembali tenant-wide (fallback outlet terpilih untuk pengguna per outlet), P3-5 ukuran dalam byte. P3-1 -> legend-osqou.54, P3-4 -> legend-osqou.55.
