# Review K wasr7.24: kode pasang jembatan EDC (ws/1272-b4pair)

Diff `origin/int/rc2...ws/1272-b4pair` (head ff574ea8b). Reviewer: architect xhigh, 27 Nov. Baca kode saja.

**Hasil: LULUS, 0 P1, 1 P2, 6 P3.** P2 dibetulkan sebelum merge.

## Aman

- Sekali pakai: `consume` (`edc-bridge-pair.service.ts:168-209`) kunci perangkat lalu kode `FOR UPDATE`; penukaran kedua kalah; urutan kunci sama dengan issue/revoke. Test b4-6.
- Jawaban gagal seragam 400 `EDC_PAIR_CODE_INVALID`; 429 hanya IP. Beda timing paling jauh membocorkan selector hidup (DoS kunci, bukan ambil kode): diterima.
- Selector 4 + HMAC: 5 tebakan dari 923.521 lalu terkunci; HMAC cegah tebak offline. Hitungan salah autocommit.
- IP: `req.ip` ikut hop count `TRUST_PROXY`; XFF klien diabaikan; IPv6 per /64; hanya digest disimpan; store DB.
- Route tanpa sesi lewat SECURITY DEFINER (pola 0541), `search_path` dipatok, EXECUTE hanya `legend_app`, dibaca ulang di bawah RLS.
- Token terikat perangkat pemilik kode (test b4-5); `token_hash` lama diganti di transaksi sama.
- Kode/token/hash tidak di audit/log (test b4-1); `no-store` di tiga route.
- 0543: FK komposit, RLS tenant+outlet, REVOKE DELETE/TRUNCATE, custom.sql sama.
- Android: AES-GCM Keystore, `allowBackup=false`, cleartext mati.

## P2

1. Pasang ulang tidak memutus tablet lama di instance API lain: `edc-bridge-pair.service.ts:283` hanya tutup socket lokal; perpanjangan lease (`cloud-runtime.ts:662-673`) hanya cek `revoked_at`. Fix: simpan `tokenHash` di sesi saat `authenticate`, tambah `eq(tokenHash)` di UPDATE perpanjangan, null = `token_revoked`. Test: pasang ulang tanpa `runtime.revoked` -> tick berikut goodbye; instance sama -> token lama ditolak, socket ditutup.

## P3

1. Audit `paired` tanpa digest IP (`service:246`). Teruskan `ipDigest`.
2. `/api/edc-bridge/pair` belum di `PUBLIC_RATE_LIMIT_PATHS` (`public-rate-limit.ts:73`).
3. Angka 5 di SQL dan TS: test kontrak atau komentar "ubah bersama migrasi".
4. Gagal `release_ip_slot` sesudah commit -> 500 padahal token terbit (`service:279-281`). Best-effort try/catch.
5. Android `SetupActivity.kt:91-99`: ganti host dengan token lama mengirim token ke host baru. Wajibkan kode baru bila host berubah.
6. `TRUST_PROXY` salah di produksi = semua tablet satu ember. Catat di `docs/deployment.md`.

## Keputusan CTO (27 Nov)

Perbaiki P2 dan P3 1-6 semua (P3-3: test kontrak). Selector 4 karakter diterima (risiko hanya kunci kode, terbit ulang). Re-review: architect sama, diff perbaikan saja.

## Re-review K (27 Nov, diff ff574ea8b..9a5007d10, xhigh)

LULUS. P2 tertutup: sesi menyimpan hash token (`cloud-runtime.ts:124,508`), perpanjangan lease mensyaratkan hash sama (`:681`); test b4-p2a/b4-p2b. P3 1-6 tertutup, tanpa regresi, tanpa temuan baru.
