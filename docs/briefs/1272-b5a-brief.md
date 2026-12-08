# B5a (legend-wasr7.23): adapter EDC `bca_cloud`, stub dulu

Peran: engineer (Opus, uang). Worktree baru `../legend-1272-b5a` dari `origin/int/rc2` (sesudah B2 digabung), cabang `ws/1272-b5a`. Tanpa migrasi baru kecuali perlu (nomor bebas berikut 0542).

## Baca dulu
- `docs/design/edc-auto-cloud.md` bagian "Temuan dokumentasi ECR online" dan "Keputusan" no. 1.
- `docs/design/edc-bridge-protocol.md` bagian "Provider cloud".
- `apps/api/src/edge/edc/{agent.ts,cloud-runtime.ts,bridge-provider.ts,resolver.ts}`, `docs/qa/1272-b2-review.md` (Re-review, P3 untuk B5a).
- Bead: `bd show legend-wasr7.23` (notes wajib).

## Kerjakan
1. Provider `bca-cloud-provider.ts` (antarmuka `EdcProvider` sama dengan bridge): sale = `POST /openapi/v1.0/ecr/payment`, inquiry = `POST /openapi/v1.0/ecr/inquiry-status`, void = `transType` 08. Klien SNAP terpisah (`bca-snap-client.ts`): OAuth2 client_credentials (token cache sampai kedaluwarsa - 60 s), `X-TIMESTAMP`, `X-SIGNATURE` (asimetris untuk token, simetris HMAC-SHA512 untuk transaksi), `X-PARTNER-ID`, `X-EXTERNAL-ID` baru tiap request, `CHANNEL-ID`, `ORIGIN`. Format tanda tangan persis tunggu dokumen resmi: tulis di satu modul dengan TODO bertanda `BCA-DOC` dan test vektor yang jelas ditandai "belum diverifikasi bank".
2. Aturan uang: `partnerReferenceNo` tetap per percobaan bayar (dari trace agent), nominal dari server. `202IS00`, `504IS00`, timeout, error jaringan, 5xx, respons tak terbaca = `unknown` lalu inquiry; tidak pernah `failed` sesudah request terkirim. `409IS00` (external id ulang) = bug, `unknown` + alert. Hanya `4xx` yang jelas ditolak sebelum diproses = `failed`/declined sesuai kode.
3. Konfigurasi: env `EDC_BCA_CLOUD_*` di `apps/api/src/config/env.ts` (base URL, client id, client secret, private key path, partner id, channel id), validasi; tanpa kredensial = provider tidak terpasang, outlet `bca_cloud` dapat `EDC_AGENT_NOT_READY` -> EDC manual X1. Daftarkan nama key di `.env.example` dan `deploy/single-vm/runtime.env.example` (bila ada). Jangan baca `.env*` lain.
4. Notes bead: `evidence()` parse lewat `ecrResultSchema`/`ecrInquiryResultSchema` sebelum disimpan (bridge dan bca); `ensureOutlet` hanya untuk outlet yang punya terminal `bca_cloud` aktif (bukan tiap buka opsi bayar).
5. Stub server BCA untuk test (`src/test/helpers/bca-ecr-stub.ts`): approved, declined, 202 lalu inquiry approved, 504 lalu inquiry not_found, putus sesudah kirim, 409, token kedaluwarsa.
6. Test gagal-dulu `src/test/edc-bca-cloud.test.ts`. Log tanpa token, secret, signature, PAN.
7. Doc: bagian "Provider bca_cloud" di `edc-bridge-protocol.md`, progres di `docs/briefs/1272-b5a-progress.md`.

## Selesai bila
Pra-gate AGENTS.md lulus, test terarah EDC via `heavy` lulus, typecheck api (+web bila shared berubah), commit + push `ws/1272-b5a`. Lapor maks 10 baris. Review K architect xhigh menyusul.
