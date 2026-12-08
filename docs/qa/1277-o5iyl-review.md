# Review K legend-o5iyl

## Review 1 (d678dd107..0c24faa89): GAGAL

- P1 `refund-recon-hold.service.ts:608`, `payment-provider-partial-refund.ts:393`: fact `synthetic_full` hanya sisa transaksi, jadi selalu < hold bila refund sendiri sedang jalan; `not_this_intent` ditolak (:944); hold sah macet selamanya (d-28: refund 100k selesai tetap 409).
- P2: hold terbuka tetap dihitung `openReconHoldIdrSql` (kredit DP, OrderGiven) padahal refund sendiri sudah dikurangi; terpotong dua kali, kredit tamu/refund tender lain terblokir. Payout/tutup buku tidak terpengaruh.
- P3: `synthetic_hold` di :609 tidak pernah jalan.

## Keputusan CTO (2 Des)

Pengecualian resmi aturan 1119 untuk cakupan `synthetic_full`: status refunded penyedia berlaku untuk seluruh transaksi, jadi ukurannya transaksi. Hold `synthetic_full` ditutup bila `transactionLeftIdr = 0` DAN tidak ada refund sendiri yang masih berjalan untuk transaksi itu. Total keluar tetap <= dibayar (SO ronde 13, CTO 19 Nov). Satu helper `syntheticFullCoversSql` di `refund-hold-coverage.ts`, dipakai auto-close dan resolver. d-27/28/28b kembali 200 tanpa fact baru; test baru: hold tetap terbuka selama sisa transaksi > 0 atau refund sendiri masih jalan.

## Re-review (0c24faa89..8f1cf4f09): LULUS

- Satu syarat `syntheticFullCoversSql` di kedua penutup, tanpa fact karangan; auto-close lebih ketat dari sebelum cabang (cek refund sendiri berjalan). Hold tidak macet (refund sendiri gagal → `synthetic_hold` tambal sisa → tutup).
- P3 (kartu baru, bukan regresi): potong dua kali di `openReconHoldIdrSql` selama hold terbuka; membatasi, outlet tidak rugi.

## Review K legend-vbb2w (64a2e15b0..eb4ba79eb): LULUS sesudah 1 perbaikan

- P2 review 1: refund sendiri yang sudah digemakan fakta penyedia ikut mengurangi hold → kredit bisa melebihi uang. Dibetulkan (`NOT EXISTS ... ownRefundEchoesFactSql`), test vbb2w-07 gagal-dulu.
- Refund gagal/selesai → hold kembali penuh (membatasi); dua hold satu refund dipakai sekali.
