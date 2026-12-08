# Review K legend-v9bfj (fix/v9bfj 3338f728c): LULUS

Architect, 2 Des. Tanpa P1/P2.
- Payout tidak terposting dua kali saat dilepas (kunci idempoten dikunci sebelum posting, consumer.ts:406-424); parkir tidak memposting apa pun; jalur fund vs intent benar.
- P3 jam: cutoff 3 hari pakai `Date.now()` server, `dead_lettered_at` pakai jam DB (amounts.ts:1543). Sudah ada sejak 3r6r (sale juga). Kartu terpisah.
- P3 test: AJ-V9BFJ-04 tambah assert `journalCount === 2` sesudah dilepas. Dibetulkan sebelum merge.
- P3 celah diketahui: payout hanya dilepas oleh replay receipt, bukan posting manual (sama dengan 3r6r).
