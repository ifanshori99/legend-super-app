# Review K B5a (legend-wasr7.23) adapter `bca_cloud`

Cabang `ws/1272-b5a` head 5f6c226a4. Architect xhigh, 27 Nov, baca saja. **LULUS, 0 P1/P2, 3 P3.**

## Aman
- 4xx = `declined` hanya bila sale, status HTTP = 3 digit awal kode SNAP, status 400/401/403/404/429 (`bca-cloud-provider.ts:346-353`); 404/429 proxy tanpa body SNAP = `unknown`. Satu kirim per trace; approve susulan ditandai rekonsiliasi (`agent.ts:1193-1205`). Inquiry/void tidak pernah `declined`.
- 202/504/5xx/timeout/putus/tak terbaca/referensi beda = `unknown` lalu inquiry; 409 = `unknown` + alert. `failed` hanya bila request belum keluar.
- Nominal dari server, approve butuh nominal balik sama persis, IDR bulat saja.
- `partnerReferenceNo` = trace; inquiry pakai referensi sama; `X-EXTERNAL-ID` baru tiap request.
- Log tanpa token/secret/signature/PAN/body (test b5a-17); `maskedPanSchema`; bridge `evidence()` di-parse ulang.

## P3
1. `bca-cloud-provider.ts:243`: inquiry selalu `transType` kartu; sale QRIS bisa `not_found` (aman, beban rekonsiliasi). Fix: `method` di `EcrTraceRequest`, petakan lewat `BCA_ECR_TRANS_TYPE`.
2. `:82`: `REJECTED_BEFORE_PROCESSING` (403/404) belum dicocokkan dokumen ECR BCA. Fix: tanda `BCA-DOC`; bila dokumen menyebut 4xx sesudah terminal memproses, ganti ke daftar kode 7 digit, selain itu `unknown`.
3. `:100`: referensi void `V${trace}` (13 karakter) belum dicek batas panjang BCA.

## Keputusan CTO
Merge sekarang: provider tidak aktif tanpa kredensial BCA, jadi P3 tidak berisiko di rilis. P3 1-3 masuk bead verifikasi dokumen BCA (wajib sebelum kredensial BCA dipasang di production): tanda `BCA-DOC`, cocokkan kode/field/transType/signature/panjang referensi dengan dokumen resmi, P3-1 dikerjakan bersama.
