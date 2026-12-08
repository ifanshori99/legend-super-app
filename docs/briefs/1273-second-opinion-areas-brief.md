# Second opinion per area rilis cloud-only (27 Nov, gerbang akhir §4.6 docs/design/cloud-only-release.md)

Pengganti second-opinion Codex (founder: Claude saja). Reviewer segar: tulis temuan sendiri dulu, baru boleh buka docs/qa/1272-*-review.md untuk membandingkan.

Worktree: `/Users/ifanshori99/Projects/legend super app/legend-rc1` (int/rc2 eeea81fcf). Baca saja, tanpa job berat (tanpa test, tsc, build). Diff per merge: `git diff <M>^1 <M> -- . ':!apps/api/drizzle/meta' ':!*.png'`.

Aturan founder: "jangan sampai rugi" (tidak ada pihak dibayar lebih, outlet tidak rugi), kafe tidak boleh terkunci, rahasia tidak bocor ke log, akses dicek di API bukan UI.

## Area A: Offline POS (xhigh)
Merge: 9dd2206f5 (O1+O2), 10652975e (O3), 926cfed93 (O4), 300d8f31d (O5), 16b189ad2 (ss7n5), 08cc38683 (wasr7.15). Desain §2 + "Keputusan CTO O2/O4".
Cari: penjualan offline hilang/ganda saat ingest ulang, seri struk tabrakan antar perangkat, harga/pajak dari bekal basi, void/refund offline sesudah shift tutup, kas laci vs ingest, tenant/outlet lain bisa menulis batch, bekal bocor data (PIN, harga modal).

## Area B: EDC otomatis + manual (xhigh)
Merge: d2717f49c (X1), 032b4b056 (X2), 416f4bbda (X2-UI), b6629b9b5 (B1), 2ea44290a (B2), 46013101c (B3 Android), 23d059d94 (B5a BCA stub), 38656a67e (B4 pairing), 748ef3abd (f1mmf), afba767f4 (wasr7.25), 1bef040c9 (signing). Desain docs/design/edc-auto-cloud.md, docs/design/edc-bridge-android.md.
Cari: tagihan tercatat lunas tanpa approved, approved tapi tidak tercatat (unknown tidak direkonsiliasi), sale ganda di EDC (retry/idempotensi), void salah terminal, pairing code ditebak/dipakai ulang, token perangkat lintas outlet, PAN/data kartu di log, CSV settlement salah cocok, rahasia BCA.

## Area C: Duitku kasir dan tamu, non-biaya (xhigh)
Merge: 9564be253 (C2a), 527994433 (C3a), b568f756b (C3b), 17842f9fc (C4b), 9bd7c4807 (C2b), 5061a12a6 (9yw78.12), bcabb312f (V1). Area biaya K1-K5 sudah LULUS second opinion, jangan diulang.
Cari: dua kode bayar hidup untuk satu tagihan (bayar ganda), callback palsu/replay, VA terlambat sesudah lunas lewat metode lain, refund melebihi bayar, open bill hitung ganda (lihat bead legend-7adhb), impor CSV settlement salah tenant, MFA impor bisa dilewati, voucher/poin dipakai dua kali.

## Area D: Cetak tanpa mini PC (high)
Merge: 812636c35 (K0+P1+P2), 9d1300298 (P3). Desain §3.
Cari: struk menampilkan angka beda dari server (total, pajak, biaya), cetak ulang tidak ditandai, byte ESC/POS bisa diambil tenant lain, injeksi teks ke perintah ESC/POS, saklar EDGE_NODES_ENABLED bisa dilewati.

## Laporan
Tulis ke `docs/qa/1273-second-opinion-<area>.md` di repo legend utama (`/Users/ifanshori99/Projects/legend super app/legend`), Indonesia, maks 40 baris: LULUS/GAGAL, P1/P2/P3 dengan file:line dan skenario rugi konkret, daftar yang belum dicek. Balasan ke CTO maks 10 baris.
