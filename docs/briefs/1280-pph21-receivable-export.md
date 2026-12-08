# 1280 legend-f2rv sisa: piutang PPh21 di ekspor pajak (tingkat K, pajak)

Dasar: `int/rc2` f9e961a39. Worktree `../legend-fix-f2rv`, cabang `fix/f2rv`: `git worktree add ../legend-fix-f2rv -b fix/f2rv f9e961a39`, `pnpm install --frozen-lockfile`, `pnpm dev:prepare` (gagal: lapor, jangan reset DB).

Audit 2 Des: rekap pajak, Coretax PBJT, PPh21 dari payroll, PPh23, PPN masukan sudah ada. Sisa satu: komentar founder di `bd show legend-f2rv` (B8, dari legend-kn3n bagian 2). Slip punya `tax.pph21ReceivableIdr` (kekurangan potongan yang jadi piutang karyawan). Ekspor PPh21 / bukti potong tahunan A1 harus menghitungnya sebagai pajak yang dibayar karyawan: dipotong = W + tunjangan + piutang, sama dengan engine (`priorTax`). Setoran tetap = T.

Semua test ekspor sekarang memakai `pph21ReceivableIdr: 0` (`payroll-coretax-a1-export.test.ts:402`, `payroll-coretax-export.test.ts:383`), jadi belum terbukti.

Tugas:
1. Baca engine (cari `priorTax`, `pph21ReceivableIdr` di `packages/shared/src/hris/payroll*` dan `apps/api/src/services/payroll-*`) dan brief `docs/briefs/170b-second-opinion-pph21-receivable.md` untuk arti W, tunjangan, T.
2. Test gagal-dulu dengan piutang > 0: A1 tahunan (`payroll-coretax-a1.service.ts`, `Article21IncomeTax`), ekspor PPh21 bulanan Coretax (`payroll-coretax-export`), dan rekap pajak akuntansi (`accounting-tax-source-pph21.ts`). Harapan: pajak dipotong/terutang karyawan termasuk piutang sesuai engine; setoran (yang dibayar ke negara) tetap T, tidak dobel; piutang yang kemudian ditagih (open item 972) tidak dihitung dua kali.
3. Bila sebuah ekspor sudah benar: cukup test. Bila salah: perbaiki minimal. Jangan ubah engine hitung slip atau nilai slip yang sudah disegel.
4. Ragu arti angka (mis. kolom Coretax mana yang memuat piutang): pilih yang tidak membuat setoran ke negara lebih kecil dari engine, catat di laporan sebagai keputusan terbuka.

Aturan: jangan sampai rugi; commit WIP tiap langkah, jangan push, jangan `git stash`; data test hanya di tenant buatan sendiri, jam DB.

Verifikasi: `LEGEND_TEST_FILES="apps/api/src/test/payroll-coretax-a1-export.test.ts apps/api/src/test/payroll-coretax-export.test.ts apps/api/src/test/accounting-tax-source-pph21.test.ts apps/api/src/test/payroll-pph21-receivable-open-item-972.test.ts <test baru>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck` (web juga bila shared berubah), prettier + eslint, `pnpm db:generate` kosong. Laporan maks 8 baris.
