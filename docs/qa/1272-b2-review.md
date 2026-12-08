# Review K B2 (legend-wasr7.21) agent EDC cloud

Cabang `ws/1272-b2`, head 1284e298d. Reviewer: architect Opus, effort xhigh. Kode dibaca, test tidak dijalankan.

**Hasil: GAGAL. 0 P1, 3 P2, 6 P3.**

## Aman

- Hasil hanya diterima bila perangkat, tenant, outlet, terminal, op, trace dan replayOf sama dengan perintah tersimpan. Hasil telat dicocokkan di tenant + outlet + perangkat + terminal, disimpan dan di-ack, tidak menyelesaikan ledger (`cloud-runtime.ts:821-921`).
- Lease: terminal pindah tablet hanya sesudah issuedAt + ttl + 330 s jam cloud (`:593-616`). Perintah tidak dikirim bila sisa lease < 30 s (`:714`).
- Sesudah perintah terkirim, putus/timeout/refused/stop selalu `unknown`, tidak pernah `failed` (`bridge-provider.ts:95-143`, `cloud-runtime.ts:746,1027`).
- Kunci outlet hilang: proses API hidup, hanya outlet itu berhenti, sale `unknown`, kunci diambil ulang (`:499-534`).
- Token: hanya hash di DB, banding waktu-konstan, terikat id perangkat. Cabut memutus socket, perpanjangan lease memeriksa cabut, tidak lintas tenant (`:346-389,416,543-554`).
- Migrasi 0541 lengkap: CHECK BRI di 3 tabel, FK komposit tenant+outlet, RLS tenant+outlet, REVOKE DELETE, fungsi SECURITY DEFINER seperti 0114.
- Jalur edge tetap didahulukan (`resolver.ts:23`). Production belum punya codec bank, ECR tetap terkunci. Nominal selalu dari server.

## P2

1. `edc-bridge-device.service.ts:256-331`: penugasan terminal bisa mengganti tablet, `link_port` atau `link_baud_rate` saat ada sale `pending`/`unknown`. Inquiry bisa ke EDC fisik lain; `not_found` dari situ bisa membuka bayar dua kali (EDC-03 dilewati). Fix: cek seperti `payment-admin-config.service.ts:501-521` (`EDC_TERMINAL_BUSY`) untuk tiap terminal yang berubah atau dilepas, test gagal-dulu.
2. `routes/edc-bridge.routes.ts:65-125`: API perangkat (daftar, terbitkan, cabut, tugaskan) tanpa test. Fix: test 403 tanpa `payment.edc.manage` di outlet itu, 404 perangkat outlet/tenant lain, cabut lewat route memutus socket, token tidak di audit/log, `Cache-Control: no-store`.
3. Titik pasang `bca_cloud` kurang untuk B5a: outlet hanya diambil saat tablet `hello` (`cloud-runtime.ts:456,467,539`). Outlet yang hanya punya terminal `bca_cloud` tidak pernah punya agent (`:328`). Fix: method publik `ensureOutlet` (boot atau request untuk outlet `bca_cloud`), tulis aturannya di bagian "Provider cloud" `edc-bridge-protocol.md`.

## P3

1. `cloud-runtime.ts:765-803`: error sesudah `socket.send` berhasil bisa mengembalikan null, sale tercatat `failed` padahal terkirim. Fix: sesudah send selalu kembalikan `answer` (unknown).
2. `:684`: `renewAll` tidak dijaga dari tumpang-tindih (juga dengan `hello`, `:456`); leaseId memori, DB, tablet bisa beda (`:585`). Fix: satu renew berjalan per sesi.
3. `:894`: insert perintah gagal, hasil tidak pernah di-ack, tablet kirim ulang terus. Fix: coba ulang insert, atau ack sesudah hasil diterima di memori.
4. `:849-868`: hasil telat hanya menyimpan outcome; terminal tanpa inquiry kehilangan kode approval dan RRN. Fix: simpan field tanpa PAN.
5. `:985-1006`: `release_sent_at` dicatat saat masuk buffer, tidak dikirim ulang. Hanya soal penyimpanan (batas 30 hari tetap berlaku).
6. Test b2-7 belum mencoba hasil telat lintas outlet (A2). `edc-settlement-csv-parse.ts:100`: impor CSV BRI diterima tanpa contoh file asli.

Risiko sisa: pemegang token bisa memalsukan `approved`, hanya ketahuan lewat rekonsiliasi X2. Token mentah di respons POST diganti kode pasang di B4.

## Keputusan CTO (27 Nov)

- P2 1-3: perbaiki semua, masing-masing test gagal-dulu. P2-1 aturan paling ketat: terminal dengan sale `pending`/`unknown`/`in_flight` tidak boleh dipindah tablet, diganti port/baud, atau dilepas (`EDC_TERMINAL_BUSY`, pesan Indonesia). Kafe tetap jalan lewat EDC manual X1.
- P2-3: `ensureOutlet(tenantId, outletId)` publik, idempoten, dipanggil saat boot untuk outlet yang punya terminal `bca_cloud` aktif dan lazily saat sale pertama; provider `bca_cloud` belum ada (B5a) jadi cukup interface + test dengan provider palsu.
- P3 1-4: perbaiki. P3-3: ack hanya sesudah hasil tersimpan; insert gagal coba ulang 3x dengan backoff, lalu log alert `edc_cloud_result_persist_failed` tanpa ack (tablet ulang = aman, idempoten).
- P3-5: catat di `edc-bridge-protocol.md`, tidak diubah.
- P3-6: tambah test A2 lintas outlet. CSV BRI: tolak impor (`EDC_SETTLEMENT_FORMAT_UNVERIFIED`) sampai ada contoh asli dari founder; bila file bukan bagian diff B2, buat bead saja.
- Risiko token palsu `approved`: diterima untuk rilis 1 dengan rekonsiliasi X2 dan kode pasang B4.
- Re-review: architect yang sama, diff perbaikan saja.

## Re-review K (27 Nov, diff 1284e298d..4f044b5e9, xhigh)

LULUS. P2 1-3, P3 1-6, dan Keputusan CTO tertutup tanpa regresi uang. Terminal dikunci baris sebelum cek busy (`edc-bridge-device.service.ts:336-363`). `result_evidence` tanpa PAN (field dipilih satu per satu, skema membuang deret mirip nomor kartu). Ubah 0541 sah karena belum di int/rc2/main.

P3 untuk B5/B5a (tidak menahan merge, dicatat di legend-wasr7.23):
1. `bridge-provider.ts:98-120`: `evidence()` pakai keluaran codec apa adanya; parse dulu dengan `ecrResultSchema`/`ecrInquiryResultSchema`.
2. `pos-payment-options.service.ts:175` + `cloud-runtime.ts:371`: provider `bca_cloud` terpasang = tiap buka opsi bayar ambil kunci outlet (1 koneksi DB per outlet, retry tiap request). Batasi ke outlet dengan terminal `bca_cloud` aktif.
