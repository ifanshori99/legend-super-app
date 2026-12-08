# Review K legend-iojd1 (fix/iojd1 7eed7ac62): GAGAL 1x (P2), lalu re-review

Architect, 2 Des.
- P2 pos-order-corrections.ts:1459-1478: tiket yang uangnya sudah dikembalikan lewat provider (providerOutIdr) tak bisa dicabut (Rp0 ditolak TICKET_REFUND_FULL_LINE_REQUIRED, penuh ditolak REFUND_EXCEEDS_PAID); `lineRoomIdr` (order-given.ts:421) tak memotong uang provider. Fix: `ticketRoomIdr = min(roomOfLines(...), roomIdr + sisa DP)` + test penuh/sebagian lewat provider.
- P3 test F6A-10 (:379) tambah 0 ke loop.
- P3 antrean cetak edge QR+PIN: kartu legend-opgm0.
- Lolos: jam mulai max(now, clock_timestamp()) sesudah lock; HMAC HKDF-SHA256 konteks `legend:ticket-door-pin:v1`; tukar/voucher/ORD-09/refund manual/admin tertahan.
- Founder: PIN tiket tercetak sebelum rilis tidak berlaku (QR tetap; cetak ulang beri PIN baru); voucher maaf tidak bisa untuk tiket selesai/terpakai.

## Re-review 1 (diff 7eed7ac62..4e18e7eb6): GAGAL P2

- P2 `pos-order-corrections.ts:1486`: tagihan campuran (tiket 100rb + kopi 30rb), provider kembalikan 100rb di luar POS, cabut tiket memaksa kasir bayar 30rb lagi (outlet rugi 30rb). Keputusan CTO (membatasi): uang provider dianggap menutup baris tiket dulu; `ticketRoomIdr = min(max(0, room(tiket) − providerOut), roomIdr + sisa DP)`, payout dipotong ke `max(0, room(named) − providerOut)`. Test baru F6A-16. Risiko sisi tamu (bila uang provider ternyata untuk kopi, tamu kurang 30rb): dilaporkan ke founder.
- Lolos: potongan tidak bisa dipakai refund jalur lain (`recoveryCapCutIdr` hanya payload), Rp0 ditolak validator (F6A-10).
- P3: fixture `session_replication_role = replica` hanya `SET LOCAL` di fixture; ganti ke helper penjualan QRIS-provider bila ada.

## Re-review 2 (diff 4e18e7eb6..98ea7cfa4): LULUS

- Tidak ada jalan bayar lebih: keluar maks `lineRoom − providerOut`, tetap di bawah `roomIdr` + `assertRefundWithinPaid`; F6A-16 keluar total 130rb, bukan 160rb. DP tetap kembali lewat jalur DP sendiri.
- P3 (kartu baru): potongan provider per order dipakai ulang lintas tiket (tamu bisa kurang terima, outlet tidak rugi); DP sebanding pada batas bawah bisa membuat tiket macet.
- Merge int/rc2 36d12b9bb.

## Review K legend-zt3hm (64a2e15b0..6251d71be): LULUS

- Potongan provider hanya mengecil sejauh porsi tiket sebelumnya (dibaca di bawah kunci order); total keluar tetap `assertRefundWithinPaid`; F6A-17 keluar tepat sebesar bayar; retry diserialkan, baris berjalan dikecualikan.
- `pos-deposit-refund.ts` `depositShareOfRefundIdr` = rumus lama + penjaga `paidIn <= 0`.
- Poin 2 (DP sebanding) hanya menurunkan batas bawah: tidak perlu e2e sebelum merge. P3 pembulatan porsi DP: kartu baru.
