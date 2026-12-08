# Second opinion Area D: Cetak tanpa mini PC (1273)

Reviewer: Claude Opus (konteks segar), 27 Nov. Worktree legend-rc1 int/rc2 eeea81fcf, merge 812636c35 (K0+P1+P2) dan 9d1300298 (P3). Baca kode saja, tanpa test/tsc/build.

## Hasil: LULUS (0 P1, 0 P2, 4 P3)

## Yang aman (dicek)
- Angka struk = server: `receiptData` (`apps/api/src/services/pos-receipt-edge-print.ts:26`) menyalin dokumen beku apa adanya (subtotal, diskon, service, pajak, pembulatan, total, DP, tender, biaya layanan tamu + total dibayar). Tidak ada hitung ulang di tablet; fallback HTML membaca balik byte yang sama (`escpos-text.ts`). Laporan shift memakai `buildShiftReportData` yang sama dengan jalur edge (refactor tanpa ubah logika); biaya tamu tidak masuk tender, jadi tidak menggelembungkan penjualan.
- Cetak ulang ditandai di server: struk via `hadPrint` + `markReceiptReprinted` (`pos-receipt-delivery.service.ts:431`), replay kunci yang sama dipaksa `CETAK ULANG` (temuan P2 review K0+P1 sudah dibetulkan). Tiket dapur dan laporan shift via `tablet_print_marks` (upsert satu pernyataan, `xmax = 0`), balapan dua tablet: yang kalah jadi cetak ulang. Klien hanya bisa MENAMBAH tanda (`reprint || printedBefore`), tidak bisa menghapus.
- Akses: struk POST `pos.payment.accept` + `requireTrustedOrigin` + `requireCorePosWriteOnCloud`; tiket `kds.ticket.process` + izin stasiun; laporan shift hanya `seesLiveFigures` (kasir shift itu 403), shift buka 409. Semua di `withTenant`, tabel baru kena RLS tenant + outlet. Byte tidak bisa diambil tenant/outlet lain.
- Injeksi ESC/POS: semua teks lewat `toPrintableAscii` (`apps/api/src/edge/print/escpos.ts:39`) yang membuang 0x00-0x1F, 0x7F, 0x80-0x9F; nama menu/catatan/outlet tidak bisa menyisipkan ESC/GS (laci kas, potong kertas). HTML fallback di-escape dan dimuat lewat `srcdoc`.
- Saklar K0: `EDGE_NODES_ENABLED` fail-closed (hanya "true"/"1"); satu-satunya jalur insert `edge_nodes` di cloud adalah `registerEdgeNode` di belakang `requireEdgeEnrollEnabled` (`edge-nodes.routes.ts:153`). `ensureLocalEdgeNode` hanya di proses edge. Rotate tidak menghidupkan node yang dicabut.

## P3
1. GET bertulis tanpa cek origin: `GET .../tickets/:ticketId/print` (`kds.routes.ts:255`) dan `GET .../shifts/:shiftId/print` (`pos-shift.routes.ts:186`) menulis `tablet_print_marks`, sementara `requireTrustedOrigin` melewatkan GET (`middleware/origin.ts:12`). Skenario: tautan lintas situs (cookie Lax, navigasi atas) menandai tiket sebelum dicetak, sehingga tiket asli keluar "CETAK ULANG" dan dapur bisa ragu memasak. Butuh ID tiket (ULID), jadi risiko rendah; tidak ada uang. Saran: ubah ke POST (bead susulan).
2. Struk tablet tanpa baris "Kembali" dan kode metode mentah ("cash", "qris"): `receiptData` tidak mengisi `change`, template mencetak `payment.method` apa adanya (`templates.ts:127`). Kosmetik, total tetap benar; sudah ada sejak jalur edge.
3. Baris item: `modifiersTotalIdr` tidak dicetak, jadi qty x harga satuan bisa tidak sama dengan total baris di kertas. Total struk benar.
4. Tanda cetak ulang terlalu dini (aman arah): baris delivery "failed" (printer "Tanpa printer") dan baris cloud lama dihitung `hadPrint`, sehingga kertas pertama sungguhan tertulis "CETAK ULANG". Tidak merugikan; bisa membingungkan tamu.

## Belum dicek
- Byte hasil render tidak dijalankan (tanpa test); tidak dicoba di RawBT/printer fisik.
- Dialog `window.print` bisa mencetak beberapa salinan "asli" sekaligus (batas bawaan browser, di luar kendali server).
- Node edge aktif yang sudah ada di DB produksi tetap membuat cloud menolak penjualan outlet itu; tidak ada cek deploy yang menghitungnya (`deploy/single-vm/check-refund-flag.sh` hanya cek env). Pastikan kosong sebelum rilis.
- Struk pesanan training lewat tablet (`trainingMode` tidak diisi `receiptData`): belum dipastikan pesanan training bisa terbit struk.
- Laporan shift sesudah ingest offline terlambat ke shift tertutup (masuk Area A).

Pembanding: temuan sendiri ditulis dulu, lalu dicocokkan dengan `docs/qa/1272-cetak-k0p1-review.md` dan `1272-cetak-p2-review.md`; semua temuan wajib di sana sudah ada di kode.
