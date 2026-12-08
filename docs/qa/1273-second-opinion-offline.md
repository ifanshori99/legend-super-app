# Second opinion Area A: Offline POS (27 Nov, int/rc2 eeea81fcf, baca saja)

**Hasil: LULUS bersyarat.** Tidak ada P1. Ada satu P2 (tablet bisa macet permanen), sebaiknya dibetulkan sebelum rilis atau dicatat sebagai batasan operasional.

## Yang dicek dan aman
- Ingest ulang: satu eventId = satu order (PK tenant+event, cek replay sesudah kunci run `pos-offline-batch.service.ts:430-460`). Respons hilang lalu kirim ulang menghasilkan `duplicate`. Tiap event punya transaksinya sendiri di bawah `FOR UPDATE` run. Pada 409, penjualan sebelumnya sudah ter-commit dan klien mengirim ulang satu per satu (`queue.ts` sendChunk).
- Seri struk: prefix `L<n>` unik per outlet di bawah advisory lock dan tidak pernah dipakai ulang (`pos-receipt.service.ts:495-558`, CHECK `^L[0-9]{1,6}$`). Celah ditolak dan di-alert (`:507`). Nomor ganda disimpan `held/number_taken` (indeks parsial 0536). Penghitung lokal plus antrean ditulis dalam satu transaksi IndexedDB (`store.ts`), jadi aman juga dengan dua tab.
- Harga dan pajak: nominal dari payload, identitas total dicek (`order-revenue.ts:48-56`). Selisih terhadap bekal hanya ditandai (price/amount_mismatch). Bekal lama dari shift tertutup otomatis jatuh ke `shift_closed`.
- Laci: tunai masuk `shift_id` hanya bila shift open dan bukan konflik (`:836`). Tutup normal ditolak bila antrean > 0 atau perangkat pemegang bekal tidak melapor. Tutup paksa memberi tanda `offline_queue_unverified` dan alert ke owner. Shift print, jurnal, dan penjaga void sama-sama mengecualikan `shift_closed`+`event_conflict` (`pos-order-corrections.ts:204`, `accounting-auto-journal-amounts.ts:2858`, `pos-shift-print.ts:237`). Void membalik jurnal persis (`accounting-auto-journal-void.ts`). Refund lewat cash_on_hand konsisten dengan kas yang keluar dari laci.
- Akses: requireOutletPermission di path, perangkat dari X-Device-Token yang ditandatangani dan harus milik outlet, bekal harus cocok dengan perangkat+outlet+run, RLS tenant+outlet di 3 tabel baru (append-only trigger). Perangkat lain di outlet yang sama mendapat `kit_unknown`.
- Bekal: `posOfflineKitSchema` strict, tanpa harga modal dan tanpa PIN. Service worker menyimpan shell tanpa cookie dan membuangnya saat sign-out.

## Temuan
- **P2-1 Tablet macet permanen bila satu penjualan ditolak terus.** Penolakan `kit_unknown` (`pos-offline-batch.service.ts:411,428`), `sequence_gap` (`:507`), atau 403 perangkat dicabut/dipasang ulang (`assertOfflineCaller`) menghentikan run (`:218`). Penjualan itu tetap di antrean selamanya: "Nothing here deletes a sale" (`offline-queue-sheet.tsx:6`). Akibatnya sign-out tablet diblokir terus (`sign-out-button.tsx:36`) dan SETIAP shift berikutnya di tablet itu hanya bisa ditutup paksa supervisor dengan alert ke owner. Kafe tetap bisa berjualan, tetapi operasional terkunci sebagian. Saran: jalur supervisor (PIN) "laporkan sebagai perlu dicek" yang mengirim payload ke ledger `held` (alasan `stuck_<reason>`), lalu baru menghapusnya dari tablet. Uang tetap tercatat.
- **P3-1 Tidak ada daftar back office untuk penjualan offline `held` atau bertanda.** Tidak ada route yang membaca `pos_offline_sales` selain batch. Finance hanya mengandalkan notifikasi, padahal `alertSupervisors` best-effort dan menelan error (`edge/late-adjustment.ts:164`). Penjualan `held` berarti uang ada di laci tanpa order, stok, dan pajak.
- **P3-2 Dobel jual setelah permintaan online tak pasti** hanya dijaga di klien, per draftKey (`sale-guard.ts:52,80`). Item yang sama diketik ulang di keranjang baru tidak ditandai di server. Saran: tanda `possible_duplicate` saat ingest bila ada order cloud dari perangkat atau shift yang sama dengan baris sama dalam ±10 menit.
- **P3-3 Bekal basi dalam 24 jam:** perubahan harga atau pajak di cloud setelah bekal terbit tidak ditandai (perbandingan hanya ke bekal). Ini sesuai keputusan CTO, dicatat agar finance tahu.

## Belum dicek
- Apakah pasang ulang atau rotasi token perangkat menghasilkan deviceId baru (pemicu P2-1).
- `price.ts` klien dibandingkan dengan `computePosBill` server (pembulatan dan pajak inklusif): hanya memunculkan flag, bukan rugi.
- Fakta stok dan poin dari `order.paid` offline, jalur late_day dan rekonsiliasi EDC H+1 untuk tender `edc_card` offline (Area B).
- e2e, test, dan tsc tidak dijalankan (baca saja sesuai brief). Belum dibandingkan dengan review 1272-O1..O5 selain drill O5.
