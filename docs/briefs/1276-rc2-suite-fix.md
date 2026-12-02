# 1276 Perbaikan suite penuh int/rc2 sesudah W6+W11 (49d2e3014)

Kerja langsung di `../legend-rc1` cabang `int/rc2` (merge train). Jangan sentuh PNG kotor di design/screens/n5u8w. Commit hanya berkas yang diubah. Log: `/private/tmp/claude-501/-Users-ifanshori99-Projects-legend-super-app-legend/3f8f3b64-df19-4e45-b1be-6aa7a94ce9c4/tasks/bjz6fkjzu.output`.

5 test gagal nyata (ulang terarah tetap gagal):
1. `apps/api/src/test/accounting-core.test.ts` ACC-01 dan `accounting-journal-1118-same-account.test.ts` [1118-poster-legit-rule-still-posts]: POSTING_AMOUNTS_MISMATCH, fixture order.paid belum punya `paidWfcCreditIdr` (W11). Tambah key (0). Cari test lain yang membangun amounts order.paid/order.refunded manual (`grep -rn "paidPointsIdr" apps/api/src/test`) dan samakan.
2. `edge-worker-cloud-sweeps-gate.test.ts` "settles paid WFC links only in the cloud": regex `if (event.name === "payment.paid" && sweepsCloudOwnedData) await handleWfcPaymentPaid(` tidak cocok lagi dengan `apps/api/src/worker-main.ts`. Cek dulu: penjaga `sweepsCloudOwnedData` masih ada untuk handler itu (dan `sweepWfcCredits` juga hanya cloud)? Bila penjaga hilang: betulkan kode. Bila hanya bentuk berubah: sesuaikan regex, tetap menuntut penjaga. Tambah assert untuk `sweepWfcCredits` hanya di cloud.
3. `shared-device-router-decisions.test.ts`: router `wfc-staff` belum punya keputusan. Baca header test + `routes/wfc-staff.routes.ts` (auth apa yang dipakai), pilih keputusan yang benar, jangan longgarkan.
4. `edge-promo-stream-sync.test.ts` "an offline failed pull keeps a promotion without quota alive": diskon 0, harusnya 7777 (baris 953). Cari akar: perubahan W11 di `packages/shared/src/pos/calculations.ts` / `pos-order-discounts.ts`, atau masalah jam/data. Bandingkan dengan `git stash`-bebas: `git worktree add /tmp/rc2-base ce3e8f0f8` TIDAK; cukup `git diff ce3e8f0f8..HEAD -- <berkas>` dan jalankan test terarah. Bila regresi W11: betulkan kode (jangan ubah harapan test).

Flake (lulus saat diulang, bukan tugasmu): crm-promo-api, edge-failover-schema, menu-availability, public-rate-limit, e2e-az/az-a-qr-order-pay.

Verifikasi: `LEGEND_TEST_FILES="<5 berkas di atas + wfc-credit + test edge-promo terkait>" heavy pnpm test`, typecheck api (bila kode berubah, juga web bila shared berubah) lewat `heavy`, prettier + eslint berkas berubah. Commit di int/rc2, JANGAN push. Laporan maks 8 baris: commit, akar no. 4, test.
