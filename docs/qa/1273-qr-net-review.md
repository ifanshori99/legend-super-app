# Review K (uang) ws/1273-qr-net 985dc492e

Reviewer: Claude Opus segar, 27 Nov. Diff `origin/int/rc2...HEAD` di legend-1273-qrnet (5 berkas). Hanya baca kode, tidak ada test/tsc yang dijalankan.

**Hasil: LULUS. 0 P1, 0 P2, 4 P3.** Dua P3 pertama murah, sebaiknya dibetulkan di cabang ini sebelum merge train.

## Aman (dicek)
- Neto tidak bisa melebihi bruto: `least(paid_idr, sum(net))`, dan net per intent >= 0 (`qr-order.service.ts:2372-2378`, `payment-net-allocated-sql.ts:49-61`). `paid_idr` hanya naik lewat intent yang punya evidence (`payment.service.ts:3467,3525-3536`), jadi tautan tanpa refund tetap lunas penuh.
- Refund milik outlet tidak dihitung ganda: refund yang `payment_refunds` sendiri tidak dikurangkan; gema provider dari refund itu disaring `ownRefundEchoesFactSql`; dana parkir utuh dikecualikan, dan dana terpisah ikut aturan g6ept. Order yang di-void keluar dari `liveOrders`. Tidak ada jalur baru yang membuat sesi tak bisa ditutup: jalan keluar `waiterConfirmedEmpty` tetap ada (`table-session.service.ts:1427`, sesi ditutup dengan alasan `voided`).
- Filter tenant: query luar `paymentLinks.tenantId`, subquery `i.tenant_id = payment_links.tenant_id`, semua alias di dalam net SQL memakai `i.tenant_id`, ditambah RLS `withTenant`. Tidak ada alias `payment_links` di dalam subquery, jadi kolom tidak salah terikat.
- 7adhb tidak melewatkan tender sah: yang dilewati hanya tender dengan `paymentLinkId === order.paymentLinkId` (uang yang sama dengan tautan). Tunai/EDC (link null) dan QRIS POS (tautan sendiri) tetap dihitung (`open-bill-control.service.ts:415-421`).
- CSV: '-' di tengah (`INV-2026-11-27`) lolos. Reference Duitku/doit = `provider_ref` (alfanumerik, mis. awalan `DS`), jadi tidak diawali '-'. Bila ditolak pun hasilnya fail-closed: impor gagal, tidak ada uang bergerak.

## P3
1. Lompatan di net = 0 (`open-bill-control.service.ts:417`, `qr-order.service.ts:2404-2406`): tender lama yang menumpang tautan order hanya dilewati bila net > 0. Tautan direfund provider sebagian: dibayar = net (benar). Direfund penuh: net 0, tender dihitung bruto, dan sesi kembali lunas. Jadi refund yang lebih besar malah membuat tagihan tampak lebih lunas. Hanya terjadi pada baris lama (data baru tidak bisa sampai ke sini: `pos-order-payment.ts:444`). Fix: keputusan melewati tender pakai bruto `paid_idr > 0` (pilih kedua kolom), jumlahnya pakai net. Test: refund penuh + tender di tautan yang sama -> sisa tagihan = total.
2. Test tenant kedua belum ada, padahal diminta brief. `qr-order-settlement-net-1273.test.ts:143` hanya menguji sesi lain di tenant yang sama. Tambahkan: refund provider di tenant B tidak mengubah settlement maupun exposure tenant A.
3. Penjaga formula hanya di CSV. Baris JSON (`packages/shared/src/payment/admin.ts:41` `ref`) dan `reference` level laporan tetap menerima `=1+1`. Pertahanan yang lengkap: escape saat ekspor (awalan `'`) atau pakai aturan yang sama di `ref`. Kode alasan juga tetap `reference` umum, tanpa alasan "formula".
4. Sisa tagihan sesudah refund sepihak tidak bisa ditagih di sistem: tautan sudah `paid_idr` = total dan POS menolak order bertautan (`pos-order-payment.ts:444`). Staf hanya bisa memakai override (sesi jadi `voided`). Arahnya membatasi dan uang tidak hilang tanpa terlihat, tapi perlu bead alur penagihan dan pesan 409 yang menyebut refund provider.

## Belum dicek
- Tender QRIS/VA POS yang tautannya sendiri direfund provider tetap dihitung bruto di `settlementOf` (di luar diff; penjualan POS sudah selesai, jadi masuk ke jalur rekonsiliasi).
- Test belum dijalankan. Status merah sebelum fix dinilai dari kode saja (exposure 7adhb 0 -> 40.090; settlement bruto -> net).

## Re-review (8ba9ca929, 27 Nov)
LULUS. P3-1 (skip tender berbasis bruto), P3-2 (test tenant kedua), P3-3 (guard formula di ref JSON) dibetulkan. P3 baru: layar impor web belum mengenal alasan `formula`; dibetulkan di a666b87f5 (daftar alasan + katalog teks). Test web ws05-settlement-import 5/5, typecheck web, text-contract lulus.
