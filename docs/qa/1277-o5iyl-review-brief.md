# Review K legend-o5iyl (uang, refund recon)

Diff: `git -C "/Users/ifanshori99/Projects/legend super app/legend-fix-o5iyl" diff d678dd107..0c24faa89`. Kartu: `bd show legend-o5iyl` (+ notes CTO 19 Nov), sumber `docs/qa/second-opinion-refund-ronde13-1125.md`, brief `docs/briefs/1277-money-bugs.md` Tambahan 5.

Implementer: auto-close live-own hold di `payment-provider-partial-refund.ts` kini lewat `holdFactCoversSql` tanpa pengecualian `synthetic_full`; resolver `refund-recon-hold.service.ts` `assertFactCovers("synthetic_full")` → 409 `REFUND_HOLD_FACT_SHORT`. Test o5iyl-1, 1025-d-28b baru; 1025-d-27/28 diubah dari 200 ke 409.

Keputusan terbuka (implementer): hold `synthetic_full` dengan fact kurang sekarang tidak bisa `counted`, dan `not_this_intent` ditolak 422 untuk hold ini, jadi hold bisa macet tanpa jalur finance.

Cek:
1. Tidak ada jalan bayar lebih / outlet rugi; perubahan 1025-d-27/28 benar (bukan melonggarkan, tapi apakah mengubah perilaku sah?).
2. Skenario kartu (T100k, live R30k, retry fact 70k): fact 70k + refund sendiri 30k = 100k. Apakah aturan yang benar `fact + refund sendiri yang sudah selesai >= hold` (bukan fact saja)? Bila ya, apakah perbaikan sekarang membuat hold sah jadi macet?
3. Hold macet: apa akibatnya (memblok refund/payout/tutup buku?), dan jalur penutupan minimal yang aman untuk finance.

Laporan maks 6 baris: LULUS/GAGAL, temuan P1-P3 berkas:baris, usul keputusan untuk poin 2-3.
