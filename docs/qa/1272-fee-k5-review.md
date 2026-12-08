# Review K5 legend-osqou.60 (tarif biaya layanan Duitku)

Cabang `ws/1272-fee-k5`, diff 1c5b03300..e5a227aee. Reviewer Sonnet, baca saja.

**Hasil: LULUS dengan catatan, 0 P1, 1 P2, 2 P3.**

Aman: tarif <= batas C4a di API (`gatewayCredentialIssues`) dan form; QRIS/retail/paylater/kode tak dikenal ditolak; batas tidak ada = tarif ditolak; pembaca batas yang dipindah setara (K1/K2 tidak berubah); simpan membawa `maxFee*`; tanpa rahasia di form. `identity-login.service.ts` hanya pelebaran tipe.

## P2
`integrations.ts:~145` + `platform-integration.service.ts:551`: cek batas memakai `maxFee*` dari body yang sama; tidak ada larangan klien menulis `maxFee*`. Admin tenant bisa kirim `maxFeeBps_va: 10000` + `guestFees` 9999 dan lolos (tamu dibayar lebih).

## P3
1. `payment-settlement-emit.service.ts:105-117`: `feeCapOf` salinan sendiri (per kunci outlet lalu tenant); pakai pembaca bersama atas config gabungan.
2. `integrations.ts:~198-207`: `guestFees` bersarang diterima untuk provider mana pun.

## Keputusan CTO (27 Nov)
- P2: `maxFee*` hanya boleh ditulis platform. Simpan di cakupan tenant/outlet: bila `maxFee*` di body beda dari baris tersimpan, tolak 403 `DUITKU_FEE_CAP_PLATFORM_ONLY` (pesan Indonesia); cek batas selalu memakai nilai tersimpan, bukan body. Test gagal-dulu (tenant naikkan batas = ditolak; platform boleh). Periksa juga apakah celah ini sudah ada sebelum K5 (catat).
- P3-1: emit pakai `duitkuGuestFeeCap` atas config gabungan outlet->tenant; test setara.
- P3-2: `guestFees` hanya untuk provider duitku; lainnya ditolak.
- Re-review reviewer yang sama, diff perbaikan saja.

## Re-review (27 Nov, diff e5a227aee..e7389577b): GAGAL tipis
P2/P3-1/P3-2 tertutup. Celah sebelum K5 dikonfirmasi engineer (tenant PUT bisa menaikkan `maxFeeBps_*` C4a). Jalur support tidak bisa dipalsukan tenant, teraudit (`sensitiveAccess`), grant punya mode read_only/read_write.
- P2 `platform-integrations.routes.ts:~98`: `supportSessionOf` pakai `intent: "read"`, grant read_only ikut `platform: true` (sekarang ditahan `enforceSupportSession`).
- P3 `platform-integration.service.ts:251`: audit hanya `configKeys`, nilai `maxFee*` tidak tercatat.
- P3 race pembuatan baris (~650): cek tidak diulang; aman (batas hilang = tarif ditolak).
Keputusan CTO: P2 syaratkan `accessMode === "read_write"` + test; P3 audit catat nilai `maxFee*` lama/baru (bukan rahasia); P3 race diterima. Route platform khusus untuk `maxFee*`: bead terpisah, bukan rilis 1.

## Re-review 3 (diff e7389577b..88b3d6ce2): LULUS dengan catatan
- P2 `auditSnapshot` (`platform-integration.service.ts:~252`) + allowlist `core-audit-writer.ts:~24`: kunci `maxFee*` apa pun dengan string <= 500 lolos masker (bisa isi kartu/rahasia, termasuk baris lama pra-K5).
- P3 test route: tenant biasa PUT ubah `maxFee*` = 403, support read_write = sukses.
Keputusan CTO: P2 saring `^maxFee(Bps|FlatIdr)_[a-z]+$` + nilai integer saja, test `maxFeeNote: "4111…"` tidak muncul; P3 tambah test route. Tanpa re-review lagi bila test lulus (CTO cek diff).
