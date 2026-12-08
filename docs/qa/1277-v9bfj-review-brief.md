# Review K: legend-v9bfj (cabang fix/v9bfj, worktree ../legend-fix-v9bfj, commit 3338f728c, dasar int/rc2 0e4b6f3cd)

Kartu: payout `payment.refunded` yang menunggu receipt dead-letter > 3 hari harus parkir `AUTO_JOURNAL_RECEIPT_DEAD_LETTERED`, bukan menunggu tanpa batas; dilepas lagi saat receipt di-replay dan terposting.
Diff: `git -C ../legend-fix-v9bfj diff 0e4b6f3cd..fix/v9bfj`. Berkas: `accounting-auto-journal-amounts.ts`, `accounting-auto-journal-consumer.ts`, test `accounting-auto-journal.test.ts` (AJ-V9BFJ-01..04).
Cek: jangan sampai rugi (payout tidak terposting dua kali saat dilepas; parkir tidak menyembunyikan payout yang sah; receipt fund vs intent benar), jam DB dipakai untuk 3 hari, idempoten saat replay, test benar-benar membuktikan. Celah `payment.provider_refunded` sudah jadi kartu terpisah, bukan temuan.
Tulis hasil ke `docs/qa/1277-v9bfj-review.md`: LULUS / GAGAL, temuan P1-P3 dengan berkas:baris dan skenario. Laporan maks 6 baris.
