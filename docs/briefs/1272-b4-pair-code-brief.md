# Brief wasr7.24: kode pasang jembatan EDC (ganti token langsung)

Peran: engineer (Opus, akses + migrasi). Worktree `../legend-1272-b4pair`, cabang `ws/1272-b4pair` dari `origin/int/rc2`. Migrasi berikut: **0543**.

## Masalah

`POST /api/edc-bridge/devices` (`apps/api/src/routes/edc-bridge.routes.ts:85-91`) mengembalikan token perangkat mentah. Token itu harus diketik/disalin ke tablet. Risiko: token panjang hidup lama terlihat di layar BO/log browser.

## Hasil yang diminta

1. Tabel `edc_bridge_pair_codes` (0543): tenant_id, outlet_id, device_id (FK komposit tenant+outlet seperti 0541), `code_hash` (sha256, bukan kode mentah), `expires_at` (10 menit), `used_at`, `failed_attempts`, created_by. RLS tenant+outlet, REVOKE DELETE, pola sama dengan 0541. Mirror di `*.custom.sql` bila ada pola itu.
2. `POST /devices` (dan "terbitkan ulang") mengembalikan **kode pasang 8 karakter** (alfabet tanpa 0/O/1/I/L, crypto random), bukan token. Satu kode aktif per perangkat; terbit kode baru membatalkan kode lama. `Cache-Control: no-store`. Kode tidak masuk audit/log.
3. `POST /api/edc-bridge/pair` (tanpa sesi, hanya untuk tablet): body `{ code, deviceFingerprint? }` strict zod. Sukses: kode sekali pakai (update `used_at` dengan kondisi `used_at is null and expires_at > now()` dalam satu statement / row lock), terbitkan token perangkat (hash di DB seperti sekarang), jawab token sekali. Gagal: jawaban sama untuk kode salah/kedaluwarsa/terpakai (`EDC_PAIR_CODE_INVALID`, tanpa bocor alasan). Batas: 5 salah per IP per 15 menit dan 5 salah per kode (kode terkunci). Pakai rate limiter yang sudah ada di repo bila ada (grep), jangan bikin store memori yang hilang saat restart bila ada pola DB/Redis.
4. Route ini dikecualikan dari `requireAuth`/`requireTrustedOrigin` (tablet bukan browser) tapi tetap `jsonBody` dan batas 100 kB. Tulis alasannya di komentar dan di `docs/edc-bridge-protocol.md`.
5. Android `apps/edc-bridge-android`: layar pasang menerima kode 8 karakter, menukar lewat `/pair`, simpan token di penyimpanan aman yang sudah dipakai app. Bila app sekarang menerima token mentah, ganti. Build Android tidak wajib bila SDK tidak siap; minimal unit test Kotlin yang ada tetap lolos (`heavy`).
6. UI BO untuk menampilkan kode belum ada (bagian B4 UI, legend-osqou.19, butuh mockup). Jangan bikin UI web.

## Test gagal-dulu

- Kode benar sekali → token; kedua kali → `EDC_PAIR_CODE_INVALID`.
- Kedaluwarsa → invalid. Kode lama sesudah terbit ulang → invalid.
- 6 salah dari IP sama → 429; kode terkunci sesudah 5 salah walau benar.
- Lintas tenant/outlet: kode perangkat outlet A tidak memberi token outlet B (token terikat perangkat pemilik kode).
- POST /devices tidak lagi mengandung token; kode tidak muncul di audit.
- Dua penukaran bersamaan kode sama: hanya satu sukses.

## Pra-gate

prettier, eslint, `pnpm db:generate` kosong, tsc api via `heavy`, test terarah via `heavy` (`LEGEND_TEST_FILES=... heavy pnpm test` dari root worktree). Commit + push per langkah. Laporan maks 10 baris. Jangan baca `.env*`.
