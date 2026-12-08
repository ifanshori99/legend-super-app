# 1273 Offline second opinion P2-1: penjualan offline tertahan bisa dilaporkan supervisor

Worktree `/Users/ifanshori99/Projects/legend super app/legend-1273-offstuck`, cabang `ws/1273-offline-stuck` dari int/rc2 eeea81fcf. Sumber: `docs/qa/1273-second-opinion-offline.md` P2-1 (repo legend utama). Desain offline: `docs/design/cloud-only-release.md` §2 + Keputusan CTO O2/O4.

Masalah: sale offline yang ditolak permanen (`kit_unknown` pos-offline-batch.service.ts:411,428, `sequence_gap` :507, 403 perangkat dicabut/dipasang ulang via assertOfflineCaller) menghentikan run (:218) dan tetap di antrean tablet selamanya (offline-queue-sheet.tsx:6). Sign-out terblokir (sign-out-button.tsx:36), tiap shift harus ditutup paksa.

Keputusan CTO ("jangan sampai rugi", uang tetap tercatat, kafe tidak terkunci):
1. Endpoint baru, diautentikasi sesi staf yang login di tablet + persetujuan supervisor (pola PIN supervisor POS yang ada), BUKAN token perangkat (karena token bisa sudah dicabut). Tenant/outlet dari sesi terverifikasi, `requireTrustedOrigin`, izin POS yang tepat (cek permissions.ts). Body: payload sale offline apa adanya + alasan klien.
2. Server menyimpan baris `pos_offline_sales` state `held` dengan alasan `stuck_<reason>` (tanpa membuat order, stok, pajak, jurnal; sama dengan held biasa). Idempoten per eventId: lapor ulang = jawaban sama; eventId yang sudah `ingested` = jawab ingested, jangan buat baris kedua. Payload divalidasi skema yang sama dengan ingest; deviceId/outlet di payload yang tidak cocok dengan tenant sesi ditolak. Audit log (supervisor, perangkat, eventId, nominal). Alert supervisor/owner seperti held biasa.
3. Klien (apps/web POS offline): di lembar antrean, sale yang ditolak permanen dapat tombol "Laporkan ke kantor" -> dialog PIN supervisor -> sesudah server menjawab held/ingested, baru hapus dari penyimpanan lokal. Gagal jaringan = tetap di tablet. Teks baru ke katalog (`node --test tests/text-contract.test.mjs`). Screenshot 390 dan 1280 lewat helper yang ada.
4. Migrasi hanya bila kolom/enum perlu (nomor sesudah yang terakhir di apps/api/drizzle; `pnpm db:generate` kosong sesudahnya).

Test gagal-dulu: API (lapor held, idempoten, sudah ingested, tenant lain ditolak, tanpa PIN supervisor ditolak, perangkat dicabut tetap bisa lewat sesi staf, tidak ada order/jurnal dibuat) + unit/web untuk hapus lokal hanya sesudah jawaban server.

Verifikasi: `LEGEND_TEST_FILES="..." heavy pnpm test` (test baru + test offline yang ada), `heavy pnpm --filter @starter/api typecheck` dan `@starter/web typecheck`, prettier + eslint, text-contract. Commit di cabang. Laporan maks 10 baris.
