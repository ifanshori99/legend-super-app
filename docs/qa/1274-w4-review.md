# Review architect W4 (legend-zmtrl.4), 2 Des 2026

Cabang ws/wfc-w4 07b0386cb. Keputusan CTO: semua P1-P3 dibetulkan sebelum merge.

**GAGAL.** Migrasinya aman. Ada satu lubang uang lewat refund manual Finance yang harus ditutup sebelum merge.

**P1**
1. `apps/api/src/services/wfc-refund-hold.ts:28-37` dan `:52-71` hanya mencari link di `wfc_seat_reservations`, jadi link pass bulanan (`wfc_memberships.payment_link_id`) tidak dikenali. Akibatnya `refundableBalance` dan `createRefund` (`payment-admin.service.ts:151`, `:692`, `:837`) menganggapnya pembayaran biasa. Skenario: Finance me-refund penuh pembayaran pass yang masih aktif, pass tetap `active`, dan member tetap memakai semua kunjungannya gratis. Perbaikan: kedua query juga join `wfc_memberships`. Pass `active` menahan `paid_idr - refunded_idr` dan ruang refund-nya 0. Pass `cancelled` memakai rumus yang sama dengan klaim. Tambahkan test bahwa refund manual ditolak untuk pass aktif.

**P2**
2. Refund dari provider atau chargeback tidak membekukan pass. `handleWfcRefundEvent` (`wfc-refund.service.ts:459`) mengabaikan link pass, dan cabang monthly di guard (`0548_wfc_monthly.sql:228-242`) tidak memeriksa refund. Perbaikan: guard dan `bookWfcVisit` menolak kunjungan bila link pass punya refund provider atau refund selesai.
3. Ekspor konfigurasi tenant rusak untuk tenant yang punya produk bulanan. `tenant-config-outlet.ts:509` mem-parse `wfcProductSplitSchema` tanpa `visits`, jadi refine gagal dan ekspor error 500. Impor di `:762-768` juga menolak produk bulanan (`sessions === 1`). Perbaikan: ekspor `visits: sessions`, dan validasi impor `price = seat + credit × visits`.
4. Test yang belum ada di `wfc-membership.test.ts`:
   - batal lebih dari 24 jam mengembalikan kunjungan tanpa refund,
   - batal kurang dari 24 jam ditolak 409, dan batal setelah mulai ditolak guard,
   - check-in dan no-show W5 untuk kunjungan bulanan (no-show tetap terhitung).

**P3**
5. `wfc-seat.service.ts:460-471` membandingkan `wfcMemberships.productId` dengan id kursi. Query ini tidak pernah cocok, jadi hapus saja.
6. Komentar di `wfc-seat.custom.sql:90` masih menyebut 0547, seharusnya 0548.
7. `wfc-membership.service.ts` memakai jam aplikasi (`new Date()`, `:506`, `:562`), sedangkan W5 memakai jam DB lewat `clockOf`. Test di `:148` juga memakai `Date.now()`.

**Yang lolos:**
- Isi guard klaim untuk jenis lama sama persis dengan versi 0527; yang berubah hanya cabang monthly dan `membership_id` yang dibekukan.
- Semua CHECK lama tetap berlaku sama untuk data lama.
- Lock singkat karena tabelnya kecil, dan `NO FORCE` RLS ada di dalam transaksi.
- Perpanjang dijaga EXCLUDE daterange plus `one_hold_key`, jadi tidak bisa tumpang tindih atau ganda.
- Kuota kunjungan dihitung di bawah `FOR UPDATE` pass, dan satu kunjungan per hari dijaga unique index.
- Harga = biaya kursi + kredit × kunjungan, dengan batas harga terendah terburuk; tidak dikali durasi.
- Pemeriksaan jam ramai berjalan per kursi.
- Data pass terkunci per tenant, outlet, dan pemiliknya.

**Test yang perlu dijalankan** (semua menyebut tabel yang diubah migrasi):
- WFC: `wfc-schema`, `wfc-sale`, `wfc-refund`, `wfc-checkin`, `wfc-routes`, `wfc-settings`, `wfc-membership`
- CRM: `crm-promo-db`, `crm-promo-composite-fks`
- Konfigurasi dan fasilitas: `tenant-config-api`, `sealed-secret-reseal-job`, `facility-config-api`, `facility-customer-api`, `facility-list-counts`
- POS dan lainnya: `ai-tools-read-b`, `edge-order-ingest`, `pos-936-ticket`, `pos-936-so-ticket`, `pos-936-so-refund`, `pos-1059-arch`, `pos-1059-door`, `pos-1096-ticket-cashier-reads`, `acting-staff-1128-facility-ticket-outlet`
- RLS: `src/db/outlet-rls.test.ts`
