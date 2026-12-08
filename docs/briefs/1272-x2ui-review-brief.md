# Review X2 UI (legend-wasr7.18)

Cabang `ws/1272-x2ui` (head 1250b71dc), worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-x2ui`. Diff: `git diff origin/int/rc2...origin/ws/1272-x2ui`. Brief kerja: `docs/briefs/1272-x2ui-brief.md`. Hanya baca, jangan jalankan test berat.

Keputusan CTO yang sudah diterapkan: selisih (`differenceIdr`) dan `bankStatus` (`awaiting|matched|mismatch|no_match`) dihitung server di `pos-day-edc-settlement.ts`; UI hanya menampilkan. 422 membawa `rowErrors: [{row, reason}]` tanpa isi baris/PAN. `no_match` = file bank outlet+bank yang memuat terminal diunggah setelah semua penjualan terminal hari itu (proxy tanggal, file bank tanpa kolom tanggal) - CTO terima.

## Architect (review K uang, effort high)
- Angka selisih, status, dan total benar; tidak ada jalan UI/server yang menampilkan "cocok" padahal belum ada file bank atau selisih != 0.
- Isolasi tenant/outlet di query settlement dan import; izin `payment.edc.manage`/step-up MFA di route unggah.
- Tidak ada PAN/isi baris di respons, log, audit.
- Jawab: LULUS/GAGAL, Aman singkat, P1/P2/P3 file:baris + fix, maks 25 baris.

## ui-auditor
- Layar Tutup Hari (bagian EDC per terminal) dan `/kelola/pembayaran/edc-settlement`; screenshot `docs/review/img/x2ui-*.png` (390, 1280).
- Standar `~/.agents/team/ui-standard.md`. Jawab: LULUS/GAGAL + temuan file:baris, maks 20 baris.
