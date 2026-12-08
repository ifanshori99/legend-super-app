# 1273 perbaikan Duitku second opinion: settlement sesi meja neto + P3 murah

Worktree `/Users/ifanshori99/Projects/legend super app/legend-1273-qrnet`, cabang `ws/1273-qr-net` dari int/rc2 eeea81fcf. Sumber: `docs/qa/1273-second-opinion-duitku.md` (repo legend utama).

Keputusan CTO (aturan "jangan sampai rugi", pilih yang membatasi):

1. **P2** `apps/api/src/services/qr-order.service.ts` `settlementOf` (~2364-2401): uang tautan dihitung neto refund provider, bukan `paid_idr` bruto. Pakai `least(paid_idr, netAllocatedIdrSql(...))` seperti 9yw78.12 di `open-bill-control.service.ts` (lihat `payment-net-allocated-sql.ts`). Akibat: sesi meja yang tautannya direfund sepihak oleh Duitku punya sisa tagihan > 0 dan tidak bisa ditutup lunas (`table-session-operations.service.ts:303`). GET /bill ikut angka neto.
2. **P3-1** legend-7adhb `open-bill-control.service.ts:404-410`: lewati tender POS yang `paymentLinkId` sama dengan tautan order (pola `countedLinks` di qr-order.service.ts), supaya baris lama tidak dihitung ganda.
3. **P3-4** `payment-settlement-csv-parse.ts:55`: tolak `reference` yang diawali `=`, `+`, `-`, `@`, tab, atau CR (galat baris, alasan jelas), cegah formula injection saat diekspor.

Test gagal-dulu (vitest API): tautan lunas + refund provider sepihak -> sisa tagihan > 0 dan tutup sesi ditolak; refund sebagian -> sisa = jumlah refund; tanpa refund tetap lunas; tenant kedua tidak terpengaruh; 7adhb baris lama tidak hitung ganda; CSV reference `=1+1` ditolak.

Verifikasi: `LEGEND_TEST_FILES="..." heavy pnpm test` untuk file test baru + test qr-order/table-session/open-bill/settlement-csv yang ada; `heavy pnpm --filter @starter/api typecheck`; prettier + eslint pada file berubah. Commit di cabang. Laporan maks 10 baris: commit, test, sisa.
