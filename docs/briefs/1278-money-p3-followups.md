# 1278 Lanjutan P3 uang dari gelombang 1277

Dasar: `int/rc2` 64a2e15b0 (migrasi terakhir 0549). Aturan umum sama dengan `docs/briefs/1277-money-bugs.md` (jangan sampai rugi, ragu = membatasi, test gagal-dulu, test bersih data, jam DB, commit WIP, jangan push). Setup: `git worktree add ../<wt> -b <cabang> 64a2e15b0`, `pnpm install --offline`, `pnpm dev:prepare`.

| Kartu | Worktree / cabang | Isi |
|---|---|---|
| legend-zt3hm | `../legend-fix-zt3hm` / `fix/zt3hm` | `bd show legend-zt3hm`, review `docs/qa/1277-iojd1-review.md` (re-review 2 P3). Di `pos-order-corrections.ts` (~:1434-1510): (1) potongan uang provider per order dikurangi porsi yang sudah dipakai refund tiket sebelumnya (tiket B tidak ikut Rp0 karena potongan tiket A); (2) batas bawah tiket memakai DP sebanding, bukan seluruh sisa DP, supaya tiket tidak macet. Tetap: tidak ada jalan keluar > uang tersisa. Test gagal-dulu tiap poin di `pos-1269-f6a-ticket-money.test.ts`. |
| legend-vbb2w | `../legend-fix-vbb2w` / `fix/vbb2w` | `bd show legend-vbb2w`, review `docs/qa/1277-o5iyl-review.md`. `openReconHoldIdrSql` (cari di `apps/api/src/services`) tidak lagi memotong dua kali porsi hold yang sudah ditutup refund sendiri (kredit DP, OrderGiven). Jangan sentuh `pos-order-corrections.ts` (dipegang zt3hm). Test gagal-dulu skenario T100k, live R30k, hold terbuka: kredit/refund tender lain dihitung sekali. |

Verifikasi: `LEGEND_TEST_FILES="<test baru + test terkait>" heavy pnpm test`, `heavy pnpm --filter @starter/api typecheck`, prettier + eslint berkas berubah, `pnpm db:generate` kosong. Laporan maks 6 baris.

## Tambahan: legend-5t35t + legend-rblj8 (satu cabang, berkas sama; dari int/rc2 07806ee89)

| legend-5t35t, legend-rblj8 | `../legend-fix-5t35t` / `fix/5t35t` | `bd show` keduanya; review `docs/qa/1277-zmtrl22-review.md` dan `docs/qa/1277-iojd1-review.md` (zt3hm). (1) Test refund penjualan berkredit WFC bersama DP, promo, tiket fasilitas, QR yang sudah direfund provider, dan posting jurnal nyata (bukan hanya payload); bila test merah karena bug: lapor CTO dulu dengan skenario. (2) Kode 409: bedakan "uang sudah kembali lewat provider" dari batas kredit (`REFUND_WFC_CREDIT_UNSUPPORTED`). (3) rblj8: pembulatan porsi DP pada batas bawah tiket tidak boleh membuat jumlah minimum ditolak `REFUND_EXCEEDS_PAID`; test e2e order ber-DP + uang provider kembali, dan F6A-17 tiket B diminta lebih 1 rupiah ditolak 422. Install: `pnpm install --frozen-lockfile` (boleh jaringan). |
