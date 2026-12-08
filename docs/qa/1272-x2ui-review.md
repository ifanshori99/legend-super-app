# Review K X2 UI (legend-wasr7.18)

Cabang `ws/1272-x2ui` head 1250b71dc. Architect high, 27 Nov, baca saja. **LULUS dengan 1 P2, 1 P3.**

## Aman
- Selisih dihitung server dalam satu query (`pos-day-edc-settlement.ts:44-45`); skema shared menolak selisih/status yang tidak konsisten (`packages/shared/src/pos/schemas.ts:1525-1550`).
- "Cocok dengan bank" hanya bila `matched` dan selisih 0; file bank belum ada = kosong, bukan Rp 0; UI tidak menghitung uang.
- Isolasi tenant/outlet/bank/terminal; unggah: outlet milik tenant (404), cakupan outlet, `payment.reconcile`, MFA.
- `rowErrors` hanya nomor baris + `unreadable`, maks 20; tanpa CSV di storage/log.

## P2
- `day-close-screen.tsx:340,392-394` + `edc-settlement-view.ts:87-96`: semua terminal menunggu atau tanpa angka EDC -> "Tidak ada transaksi EDC yang masih perlu dicek" (menenangkan sebelum file bank ada). Fix: `flaggedAfterBankFile` -> `null` bila semua menunggu, hapus `?? 0`, tampilkan kalimat hanya bila bukan `null`; test "semua menunggu" dan "tanpa angka".

## P3
- `edc-settlement-import.service.ts:133-147`: parse sebelum cek outlet/izin/MFA. Tanpa bocor. Fix: parse sesudah cek (`:179`).

## Keputusan CTO
Perbaiki P2 + P3 (urutan cek ketat), digabung dengan audit UI `docs/qa/1272-x2ui-ui-audit.md` P2 1-3 + P3 4-7. Re-review architect diff saja.

## Re-review (27 Nov, diff 1250b71dc..806bf2bc6+)

LULUS. P2 (`null` = belum diketahui, kalimat tidak tampil) dan P3 (parse sesudah cek outlet/izin/MFA, test 404/403/MFA_REQUIRED tanpa daftar baris) tertutup tanpa regresi uang. P3 baru: kalimat "tidak ada yang perlu dicek" tampil bila sebagian terminal masih menunggu. Keputusan CTO: tampil hanya bila semua terminal sudah punya file bank (dikerjakan, test gagal-dulu).
