# B2 legend-wasr7.21: agent EDC di cloud + WSS jembatan + lease terminal + BRI

Peran: engineer (Opus). Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-b2`, cabang `ws/1272-b2` (dari origin/int/rc2 b6629b9b5). Migrasi: **0541** (satu file saja; bila perlu lebih, gabung dalam satu file).

## Baca dulu
- `/Users/ifanshori99/Projects/legend super app/legend/docs/design/edc-auto-cloud.md` (seluruhnya, termasuk "Temuan dokumentasi ECR online" + Keputusan CTO)
- `docs/design/edc-bridge-protocol.md`, `packages/shared/src/edc/bridge.ts` (kontrak B1, sudah digabung)
- `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-b1-review.md` (keputusan CTO 1-6 + re-review)
- `bd show legend-wasr7.21` (syarat wajib B2)
- `apps/api/src/edge/edc/{agent,runtime,registry,simulator}.ts`, `services/pos-edc-request.service.ts`, `services/pos-payment-options.service.ts`, `db/schema/edc.ts`, `services/pos-edc-standalone.ts`

## Tujuan
Agent EDC E1-E7 (agent.ts, aturan uang tidak diubah) jalan di proses API cloud. Kasir (PWA) -> API -> agent -> provider -> terminal.
1. `apps/api/src/edge/edc/cloud-runtime.ts`: agent per outlet di cloud (advisory lock outlet tetap; proses kedua menolak). Deploy single-vm = satu proses API; rancang untuk itu, tapi proses tanpa koneksi jembatan/lease = `EDC_AGENT_NOT_READY` (jangan pernah kirim perintah lewat proses lain).
2. **Resolver per outlet/terminal** di `pos-edc-request.service.ts` + `pos-payment-options.service.ts`, bukan `getEdgeEdcAgent()`. Jalur edge lama tetap bekerja (dibekukan, jangan rusak test-nya).
3. **Antarmuka provider bisa dipasang**: terminal punya jenis koneksi (`bridge` | `bca_cloud`, kolom di tabel terminal). `bridge-provider.ts` = transport WSS ke tablet. Siapkan titik pasang `bca_cloud` (B5a, legend-wasr7.23: server -> HTTPS gateway BCA, `202IS00`/`504IS00`/jaringan = unknown lalu inquiry) tanpa mengisinya; registry memilih provider per terminal. Tulis catatan singkat antarmuka di `docs/design/edc-bridge-protocol.md` (bagian "Provider cloud") supaya B5a tinggal mengisi.
4. `routes/edc-bridge.routes.ts`: WSS keluar dari tablet, auth token perangkat per tablet (hash di DB, tidak pernah di log), hello/lease, perintah, result, ack, `sale_record_release`. Pakai library ws yang sudah ada di deps bila ada (cek; Context7 untuk API-nya).
5. Migrasi 0541: perangkat jembatan (token hash, tenant, outlet, dicabut), lease terminal, jenis koneksi terminal, `BRI` ke `edcBankSchema` + CHECK `bank IN (...)`.
6. Manajemen perangkat (daftar/terbitkan token/cabut) cukup API + izin (`packages/shared/src/permissions.ts`); UI menyusul (B4).

## Syarat wajib (test gagal-dulu masing-masing)
- `result` diterima hanya bila `commandId` dikirim ke deviceId itu dan terminalId/op/trace/replayOf sama dengan perintah tersimpan; hasil terlambat dicocokkan dalam tenant+outlet+terminal saja; test lintas outlet dan lintas tenant.
- Lease: satu EDC satu tablet; tidak dialihkan sebelum issuedAt+ttlMs+timeout maks+30s (jam cloud); tidak kirim perintah bila sisa lease < 30 s.
- "dispatched" = sudah terkirim ke jembatan; koneksi putus/timeout sesudahnya = `unknown` -> inquiry, tidak pernah `failed`.
- Jembatan tidak terhubung = `EDC_AGENT_NOT_READY`; EDC manual X1 tetap ditolak selama sale pending/unknown.
- Token dicabut = koneksi diputus, perintah baru ditolak.
- `sale_record_release` dikirim sesudah pencocokan settlement (X2) untuk trace terkait.
- Uang: tidak ada jalur yang menjadikan sale lunas tanpa approved dari terminal; nominal selalu dari server.

## Cara kerja
- Rencana singkat dulu (tulis di `docs/briefs/1272-b2-progress.md` di worktree), lalu bangun. Commit lokal tiap langkah, `git push origin HEAD:refs/heads/ws/1272-b2`.
- Test: `LEGEND_TEST_FILES="src/test/a.test.ts ..." heavy pnpm test` dari ROOT worktree. Emulator jembatan Node kecil untuk test boleh di `apps/api/src/test/helpers/` (emulator penuh = B3).
- Pra-gate: prettier/eslint file tersentuh, `node --test tests/text-contract.test.mjs` bila ada teks UI, `pnpm db:generate` kosong, `heavy pnpm --filter @starter/api typecheck` (+ web bila shared berubah).
- Jangan baca `.env*`. Jangan pasang Android SDK. Jangan merge ke int/rc2 (CTO).
- Laporan akhir maks 10 baris: commit, test lulus, sisa, pertanyaan.
