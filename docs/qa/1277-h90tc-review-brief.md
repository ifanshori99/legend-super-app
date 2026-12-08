# Review K: legend-h90tc (cabang fix/h90tc, worktree ../legend-fix-h90tc, commit 232f36be1, dasar int/rc2 988f5f749)

Kartu (`bd show legend-h90tc`): test retur pesanan ber-DP yang mengembalikan DP ke tamu. Wajib bukti: total kembali <= tender + DP - refund sebelumnya; retur ganda (kunci sama/beda, paralel) ditolak; struk/event dan jurnal `customer_deposit` cocok. Hanya test berubah: `apps/api/src/test/pos-deposit-return-q81-db.test.ts` (h90tc-01..08 + helper `depositSale` diubah). Diff: `git -C ../legend-fix-h90tc diff 988f5f749..fix/h90tc`.
Keputusan CTO: refund DP di luar POS yang sudah ada membuat retur ditolak 409 `DP_REFUND_SOURCE_UNVERIFIED` (aturan membatasi) TETAP; bukan temuan.
Cek: test benar-benar membuktikan batas (bukan longgar "boleh potong atau tolak" yang meloloskan bayar lebih); perubahan helper tidak melemahkan 14 test lama; kunci paralel benar-benar paralel; jurnal dicek per akun dan saldo; tidak meninggalkan data di tenant contoh, jam DB. Bila menemukan celah uang di kode (bukan test): sebut skenario.
Laporan maks 6 baris: LULUS/GAGAL, P1-P3 berkas:baris.
