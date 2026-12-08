# Brief: biaya Duitku ditanggung tamu (C2b, legend-osqou.4)

Keputusan founder 27 Nov: biaya Duitku untuk e-wallet, VA (dan kartu, yang tetap ditahan) ditanggung tamu; outlet tidak boleh rugi. Mockup C2b disetujui (`design/mockups/c2b-tamu-bayar/`), perlu satu baris "Biaya layanan" per metode dan total yang berubah.

## Tugas architect (desain dulu, tanpa kode)

Tulis `docs/design/duitku-fee-passthrough.md` (Indonesia, ringkas), dasar dari kode di `../legend-rc1` (int/rc2): `apps/api/src/services/payment*.ts`, adapter Duitku, `packages/shared/src/payment/*`, C2a (tautan/DP), C3a kasir (sedang jalan, jangan bentrok).

Jawab:
1. Sumber angka biaya: tabel tarif per metode di config tenant/platform vs kuotasi Duitku `getpaymentmethod` (`totalFee`). Pilih yang membuat server satu-satunya penghitung, bisa dites, dan aman bila Duitku tidak menjawab (metode disembunyikan, bukan biaya 0).
2. Aturan: berapa yang ditagih ke Duitku (`paymentAmount` = total pesanan + biaya), pembulatan ke atas rupiah, biaya Duitku nyata di callback/settlement lebih besar dari kuotasi = selisih ke mana (paling ketat: tidak boleh mengurangi uang outlet; usulkan bagaimana).
3. Pembukuan: biaya bukan pendapatan outlet; baris terpisah di intent/order/struk/laporan; pajak (PB1/PPN) tidak dihitung atas biaya kecuali aturan bilang lain.
4. Refund: refund penuh mengembalikan biaya ke tamu atau tidak (Duitku tidak mengembalikan MDR ke merchant) -> usul paling aman untuk outlet, tandai sebagai keputusan founder bila bisnis.
5. QRIS: Bank Indonesia melarang merchant membebankan surcharge QRIS ke pengguna; konfirmasi dari aturan publik bila bisa, dan tetapkan QRIS tanpa biaya tamu.
6. Rekonsiliasi C4: settlement Duitku sekarang = total + biaya - MDR; pastikan cocok.
7. Daftar kartu kerja (server, web C2b, kasir bila perlu) dengan file, migrasi (nomor berikut 0544), dan test bukti "outlet tidak rugi".

Laporan maks 12 baris + path dokumen.
