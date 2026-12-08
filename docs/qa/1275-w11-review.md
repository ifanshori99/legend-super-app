# Review architect W11 (legend-zmtrl.12), 2 Des 2026

Cabang ws/wfc-w11 edbfed28e. Keputusan CTO: betulkan semua P1-P3 sebelum merge.

**GAGAL.** Ada satu P1: lewat jalur kompensasi, kredit WFC bisa berubah jadi uang. Sumber: `git diff origin/int/rc2...edbfed28e`. Path relatif terhadap `/Users/ifanshori99/Projects/legend super app/legend-wfc-w11/`.

1. **P1, kredit dihitung sebagai uang yang dibayar tamu.** Di `apps/api/src/services/order-issue-manual-refund.ts:193`, `apps/api/src/services/order-given.ts:261` dan `:581` hanya `'points'` yang dikeluarkan dari "uang dibayar", `wfc_credit` tidak. Contoh: kopi 50 rb dibayar kredit, pajak 5 rb tunai, lalu Finance me-refund baris kopi. Tamu menerima 55 rb uang, padahal yang ia bayar tunai hanya 5 rb, jadi outlet rugi 50 rb. Batas voucher maaf dan refund ORD-09 juga ikut terbuka. Perbaikan: ganti jadi `t.method NOT IN ('points','wfc_credit')` di ketiga query. Test: pesanan kredit+tunai, refund manual dan voucher dibatasi porsi tunai.
2. **P2, void sesudah slot habis gagal.** Index unik `wfc_credit_entries_once_key` di `apps/api/drizzle/0549_wfc_credit.sql:24` juga mencakup `expire`. Bila sweep sudah mencatat hangus, atau sudah ada void lain, insert `expire` kedua dari `restoreOneWfcCredit` (`apps/api/src/services/wfc-credit.service.ts:435`) melanggar index, dan void tertolak. Perbaikan: index unik hanya untuk `grant`. Guard sudah mewajibkan expire = seluruh saldo dan > 0 di bawah kunci, jadi hangus dobel tetap mustahil. 0549 boleh diubah di tempat karena belum merge; snapshot di-generate ulang. Test: kredit terpakai sebagian, sweep, lalu void hasilnya "expired".
3. **P2, test kontrak root merah.** Saya jalankan `tests/pos-contract.test.mjs`: 2 gagal, yaitu `byBucket` tanpa `wfc_credit` (:778) dan payload jurnal tanpa `paidWfcCreditIdr` (:1650). Perbaikan: perbarui harapan atau fixture di test itu.
4. **P2, test wajib §6 belum ada:**
   - porsi kredit tidak mendapat poin (end-to-end),
   - pass beku karena chargeback menolak kredit,
   - jurnal order berkredit seimbang dan pajaknya sama dengan order tunai (saat ini hanya dicek keberadaan aturannya).
5. **P3, kredit bisa membayar non-F&B.** Void item atau diskon sesudah tender kredit tidak mengecek ulang batas F&B (`apps/api/src/services/pos-order.service.ts:2215`, `apps/api/src/services/pos-order-discounts.ts:142`). Dengan approval, kredit akhirnya membayar barang non-F&B. Perbaikan: cek `sum(wfc_credit) ≤ wfcFnbCapOfOrder`.
6. **P3, sisanya:**
   - Guard menolak dengan 23514, dijawab 500, harusnya 409. Kasir kedua di test balapan hanya diperiksa "ada yang 201".
   - Hari bisnis saat restore memakai jam aplikasi (`apps/api/src/services/wfc-credit.service.ts:408`), harusnya jam DB.
   - Sweep satu transaksi per tenant dan memindai seluruh riwayat (:96).

Yang lain lulus:
- ledger append-only dengan advisory lock,
- edge menolak `wfc_credit`,
- void sesudah bayar dan refund ditolak,
- poin tidak dihitung dari porsi kredit,
- jurnal Dr `customer_deposit` dibungkus satu fungsi.

**Test yang harus jalan lagi:** semua `wfc-*.test.ts`, `order-*manual-refund*`, `order-recovery-refund*`, `refund-1095-voucher-room`, `order-given-history.unit`, `accounting-auto-journal*`, `loyalty-earn-replay-fix`, `pos-day-blind-own-shift`, `pos-vet9d-recap-contract`, `pos-1162-shared-document-dp`, serta root `pos-contract` dan `pos-customer-display`. CHECK di `pos_order_tenders` berubah dan tabel itu disebut 124 file test, jadi suite API penuh perlu jalan sekali lewat test-runner.
