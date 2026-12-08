# Keputusan final rilis 1 (8 Des 2026)

Founder meminta tidak ada pertanyaan yang menggantung sebelum serah terima ke engineer. Dokumen ini menutup semua pertanyaan terbuka. Setiap baris adalah keputusan, bukan usulan. Aturan pemilihan: bila ragu, pilih aturan yang membatasi pembayaran (aturan "jangan sampai rugi", 11 Nov).

Keputusan lama yang tetap berlaku: `docs/founder/keputusan-2026-11-20.md`, `keputusan-2026-11-21.md` (no. 1-32), dan memori founder di `bd memories`. Bila ada yang bertentangan, dokumen ini yang menang.

Mengubah keputusan di sini cukup dengan satu kalimat dari founder ke CTO atau engineer. Perubahan itu menjadi kartu `bd` baru, bukan penghalang rilis.

## A. Aturan uang dan bisnis

| No | Topik | Keputusan | Kode sekarang |
|---|---|---|---|
| K1 | Angka bisnis WFC (jumlah kursi, jam buka, harga day pass, harga kursi per jam, harga bulanan, target) | Diisi Owner lewat layar konfigurasi WFC di back office sebelum WFC dijual. Tidak ada angka bawaan di kode. Selama belum terisi, penjualan WFC tetap mati. Ini tugas setup founder, bukan pertanyaan terbuka. | Sudah begitu (gagal tertutup) |
| K2 | Harga pass bulanan WFC | Satu harga tetap per produk bulanan, diisi Owner. Tidak dikali durasi. Selama belum diisi, tampil "Segera hadir". | Cek di W8/W9 |
| K3 | Pembatalan WFC (W3) | Refund penuh bila dibatalkan paling lambat 24 jam sebelum slot mulai. Kurang dari 24 jam: hangus. Pass bulanan tidak bisa direfund setelah kunjungan pertama. Outlet yang membatalkan: refund penuh. | Sudah begitu |
| K4 | Pass dibekukan saat refund (W4) | Refund apa pun atas pass bulanan (termasuk yang masih tertunda) membekukan pass dan menolak check-in (409 `WFC_MEMBERSHIP_FROZEN`). Pengecualian: refund dana parkir yang tidak terkait pass tidak membekukan (kartu legend-zmtrl.21). | Beku: sudah. Pengecualian: kartu zmtrl.21 |
| K5 | Lama Wi-Fi dari pass (W6) | Wi-Fi mengikuti masa aktif pass: kursi = sepanjang slot; day pass = sampai jam tutup outlet hari itu; bulanan = per kunjungan, sampai check-out atau jam tutup. Pass aktif membebaskan tamu dari minimum belanja Wi-Fi. | Engineer cocokkan dengan W6 (zmtrl.6) |
| K6 | Kredit makan/minum WFC untuk pajak dan service charge (W11) | Tidak boleh. Kredit hanya menutup baris makanan/minuman sesudah diskon. Pajak dan service charge dibayar dengan uang. | Sudah begitu |
| K7 | Refund penjualan yang dibayar sebagian dengan kredit WFC | Maksimal porsi uang (non-kredit). Kredit tidak pernah jadi uang. | Sudah (zmtrl.22) |
| K8 | Uang muka (DP) yang sudah dikembalikan di luar kasir | Retur di kasir sesudahnya tetap ditolak (409 `DP_REFUND_SOURCE_UNVERIFIED`) supaya uang tidak keluar dua kali. Koreksi lewat finance di back office. | Sudah begitu |
| K9 | Jual pass WFC tanpa kredit | Tidak berlaku lagi: kredit WFC (W11) sudah jadi. Pass dijual dengan kredit sesuai konfigurasi. | - |
| K10 | Penyetuju kedua perubahan harga WFC | Owner mengusulkan, GM menyetujui; GM mengusulkan, Owner menyetujui. Pengusul tidak boleh menyetujui sendiri. | Sudah begitu |
| K11 | Day pass termasuk minuman | Tidak. Minuman dibeli terpisah atau dibayar dengan kredit WFC bila produk memberi kredit. | Sudah begitu |
| K12 | Kasir menerima tunai/EDC untuk WFC | Tidak di rilis 1. Tamu membeli WFC lewat QR di HP (Duitku). Dibuka sesudah rilis bila ada permintaan. | Sudah begitu |
| K13 | Biaya Duitku nyata lebih besar dari biaya layanan yang dibayar tamu | Outlet tidak menalangi. Kanal pembayaran itu dikunci otomatis, finance mengklaim selisih ke Duitku. | Sudah begitu |
| K14 | Voucher maaf | Semua voucher maaf (yang tidak terkait item gagal) wajib disetujui atasan. Tidak ada batas nominal bebas persetujuan. | Sudah begitu |
| K15 | Dampak perbaikan uang Des (dijelaskan saat gerbang rilis) | Disetujui: PIN tiket yang dicetak sebelum rilis tidak berlaku (QR tetap; cetak ulang memberi PIN baru); voucher maaf tidak bisa untuk tiket yang sudah dipakai; refund lewat dashboard Duitku untuk tagihan campuran dianggap menutup tiket dulu; refund penjualan berpromo yang sebagian dibayar kredit WFC lebih kecil. | Sudah begitu |
| K16 | Refund yang penyedianya macet saat refund DOIT dimatikan (legend-h6k7c) | Finance boleh mencatat refund manual tanpa menunggu penyedia, lewat layar refund manual (kartu 1259): bukti transfer wajib, dua orang (pengusul dan penyetuju berbeda). | Layar 1259 sudah ada; cek h6k7c |

## B. Pajak dan akuntansi

Rilis 1 memakai aturan di bawah. Akuntan meninjau sesudah rilis, sebelum tutup buku Januari 2027. Perubahan dari akuntan menjadi kartu baru dan tidak menahan rilis.

| No | Topik | Keputusan |
|---|---|---|
| K17 | Pendapatan biaya kursi WFC (legend-zmtrl.19) | Akun pendapatan jasa WFC (akun pendapatan usaha terpisah dari makanan/minuman). Diakui saat slot mulai, bukan saat dibayar. Sebelum slot mulai, uang tercatat sebagai uang muka pelanggan. Pajak daerah (PBJT/PB1) 10% dikenakan sama seperti makanan/minuman: aturan yang paling aman dari kurang bayar pajak. |
| K18 | Kredit WFC yang hangus | Diakui sebagai pendapatan lain-lain saat hangus, tanpa PBJT. Pajak penjualan dihitung saat kredit dipakai (harga penuh menu), bukan saat kredit dijual. |
| K19 | Karyawan harian yang diangkat tetap di tengah tahun (legend-7xhcl, legend-xyg0s) | Masa pajak sebagai pegawai tetap mulai bulan pengangkatan. Penghasilan sebelum diangkat dilaporkan sebagai bukan pegawai tetap (bukti potong bulanan). Bukti potong A1 hanya mencakup bulan sebagai pegawai tetap. Ekspor PPh21 bulanan membaca jenis karyawan per tanggal bayar slip, bukan jenis karyawan sekarang. Cabang `fix/7xhcl` 150406f32 direview dulu terhadap aturan ini, lalu digabung bila sesuai. |
| K20 | PPN atas biaya layanan pembayaran Duitku | Tanpa PPN di rilis 1 (keputusan founder 27 Nov). Biaya layanan pembayaran tidak masuk dasar PBJT dan tidak masuk bagi hasil. |
| K21 | Izin Duitku membebankan biaya ke tamu | Founder mengecek perjanjian merchant Duitku sebelum `DUITKU_GUEST_FEE_METHODS` dinyalakan di production. Ini tugas gerbang rilis, bukan keputusan terbuka. |
| K22 | Katalog 105 laporan (legend-31fi) | Rilis 1 wajib: laporan keuangan, absensi, gaji, dan kinerja (keputusan 25 Nov) dengan data asli. Laporan lain dari katalog 105 mengikuti sesudah rilis. Tidak perlu tanda tangan founder untuk katalog. |

## C. Scope rilis 1

| No | Topik | Keputusan |
|---|---|---|
| K23 | Bentuk rilis | Cloud saja: tablet kasir, dapur, dan perangkat lain langsung ke server cloud. Mini PC/edge dimatikan lewat saklar (keputusan 31). |
| K24 | EDC otomatis (ECR) | Tetap wajib (keputusan 32), dinyalakan per bank begitu spesifikasi ECR dan terminal uji bank tersedia dan uji lapangan lulus. Bila bank belum memberi spesifikasi sampai hari buka, outlet buka dengan EDC manual (sudah jadi dan teruji). Hari buka tidak ditunda karena ECR. |
| K25 | Reservasi | Reservasi meja umum disembunyikan di rilis 1. Pemesanan kursi WFC tetap tampil karena itu produk WFC, bukan reservasi meja. |
| K26 | VA, e-wallet, kartu lewat Duitku | Masuk rilis 1. Tiap metode terkunci sampai uji sandbox Duitku lulus di staging. Kartu kredit tetap terkunci sampai prosedur chargeback dan jurnalnya ada. QRIS jalan lebih dulu. |
| K27 | Offline | Kasir offline hanya menerima tunai dan EDC manual. Poin, voucher, DP, dan QRIS hanya saat online (rancangan cloud-only). |
| K28 | Shower | Ditunda (keputusan 26). Server menolak penjualan shower. |
| K29 | GoFood, GrabFood, ShopeeFood | Tidak di rilis 1. Kode ada dan mati. |
| K30 | Login pelanggan | Email dulu. WhatsApp (lewat KirimDev) dinyalakan sesudah nomor produksi aktif dan bukti kepemilikan nomor jadi (legend-kpg76). |
| K31 | Refund otomatis DOIT dan langganan DOIT | Mati di rilis 1. Refund dilakukan manual oleh finance, lalu dicatat. |
| K32 | SMS, kurir | Tidak ada. |
| K33 | Tanya AI di layar dapur, menu fasilitas di perangkat bersama | Disembunyikan. Tanya AI untuk back office tetap ikut rilis. |
| K34 | Harga oleh AI (W13) | Sesudah rilis. |

## D. Server dan perangkat

| No | Topik | Keputusan |
|---|---|---|
| K35 | Ukuran server | Satu VPS di Jakarta, 4 vCPU, 8 GB RAM (kartu legend-hnxp2 menguji beban pada ukuran ini). Pemindai PDF ClamAV jalan di server yang sama. |
| K36 | Penyimpanan cadangan | pgBackRest ke dua tempat terenkripsi: penyimpanan S3 di penyedia VPS dan satu tempat lain di luar penyedia itu. Latihan pemulihan wajib sebelum buka. |

## E. Mockup

| No | Topik | Keputusan |
|---|---|---|
| K37 | Layar yang menunggu mockup (UI WFC member/staf/kasir W8/W9/W12, sisa UI kasir ECR osqou.19, "Refund perlu tindak lanjut" legend-jhepl, refund QRIS kasir legend-jtsng) | Tidak menunggu mockup terpisah. Engineer membangun mengikuti design system yang ada (`DESIGN.md`, `docs/frontend.md`) dan layar sejenis yang sudah jadi. Founder melihat hasilnya sekali di staging sebelum rilis. |

## F. Yang tetap butuh tindakan founder (bukan keputusan)

Daftar ini adalah tugas, bukan pertanyaan. Rinciannya ada di `docs/HANDOFF-2026-12-08.md` bagian "Tugas founder".

1. VPS + domain (staging dan production).
2. Kredensial production DOIT, Duitku, KirimDev, email pengirim, Sentry, penyimpanan S3. Diketik langsung ke server, tidak lewat chat.
3. Spesifikasi ECR dan terminal uji dari bank (minimal 1, idealnya 2) + contoh CSV settlement.
4. Cadangan kunci rilis APK EDC Bridge di 2 tempat.
5. Isi angka bisnis WFC di layar konfigurasi (K1, K2).
6. Cek perjanjian merchant Duitku soal biaya ke tamu (K21).
7. Lihat UI di staging sekali, lalu klik setuju merge ke `main` dan deploy.
