# Second opinion area biaya layanan tamu (K1-K5), 27 Nov

Pengganti second-opinion Codex (founder: Claude saja). Reviewer segar, belum membaca review sebelumnya; jangan buka docs/qa/1272-fee-k*-review.md sampai temuan sendiri ditulis.

Worktree `/Users/ifanshori99/Projects/legend super app/legend-rc1` (int/rc2). Diff area: `git diff 35ef66add^1..11e4ef305 -- . ':!apps/api/drizzle/meta' ':!*.png'`. Desain: `docs/design/duitku-fee-passthrough.md` (repo legend utama).

Keputusan founder: biaya e-wallet/VA/kartu Duitku ditanggung tamu sebagai baris terpisah "Biaya layanan pembayaran", tidak masuk PB1 atau service charge, tidak dibagi staf, tidak pernah dikembalikan; QRIS 0; outlet tidak boleh rugi; tamu tidak boleh dibayar/ditagih lebih dari yang ia lihat. Flag `DUITKU_GUEST_FEE_METHODS` kosong di production.

Cari dengan pikiran "penyerang + akuntan":
1. Ada jalur di mana tamu ditagih biaya yang tidak dilihatnya, atau biaya > kutipan.
2. Ada jalur di mana outlet rugi tanpa terlihat (settlement, refund, bayar ganda, supersede, VA terlambat, DP, split bill, POS edge offline).
3. Biaya masuk dasar PB1/service charge/bagi hasil staf, laporan pendapatan, atau kas shift.
4. Refund mengembalikan biaya, atau batas refund salah.
5. Jurnal tidak seimbang atau biaya dobel; kasus `guest_fee_shortfall` bisa terlewat; kunci kanal bisa mengunci kafe dari semua pembayaran.
6. Akses: siapa bisa menulis tarif/batas, kebocoran di audit/log.
7. Migrasi 0544/0545: aman di data production lama.
Baca saja, tanpa job berat. Laporan Indonesia maks 30 baris: LULUS/GAGAL, P1/P2/P3 file:line, daftar belum dicek.
