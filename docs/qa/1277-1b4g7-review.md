# Review K legend-1b4g7 + legend-mz37z (fix/1b4g7 86b8ac871): LULUS

Architect, 2 Des. Tanpa P1-P3. Refund provider dilepas lewat requeueReceiptDependents, kunci `aj:provider-refund:<id>` dikunci sebelum posting (1B4G7-03: satu jurnal). Cutoff `dead_lettered_at < now() - interval 3 hari` di SQL (amounts.ts:1528), jam DB, dipakai sale/payout/provider refund. MZ37Z-01/02 membuktikan (jam aplikasi ±10 hari).
