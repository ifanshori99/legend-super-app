# Audit UI C2b (`ws/1272-c2b`, `1bef040c9..d3d1daf33`)

Dibaca dari kode dan screenshot 390/1280. Tidak ada yang dijalankan atau diedit. Path file di bawah relatif terhadap `/Users/ifanshori99/Projects/legend super app/legend-1272-c2b/apps/web/src/features/`.

**Radio ganda: tidak ada.** `PaymentMethods` hanya dirender satu kali per cabang (`ws03-qr-order/components/cart/checkout-page.tsx:402` dan `:730`). Yang dobel hanya tombol aksi (`action`). Aside memakai `hidden lg:block` dan footer memakai `lg:hidden`, jadi keduanya `display:none` dan tidak terbaca pembaca layar.

**P1 (cacat nyata)**
1. `ws05-payment/return-status.ts` (return terakhir di `returnPhase`, sekitar baris 206) dan `ws05-payment/components/payment-return.tsx:329-338`.
   - Jika polling gagal (offline, 5xx, timeout), fase tetap "Memeriksa pembayaran…" selamanya. `waitedMs` tidak dipakai saat belum ada jawaban server.
   - Fase "checking" tidak punya footer, tombol, pesan error, maupun peringatan "jangan bayar ulang". Tamu yang sudah bayar bisa terjebak lalu bayar dua kali.
   - Fix: tambah fase "tidak bisa memeriksa". Tampilkan setelah error jaringan atau 5xx, atau setelah `LONG_WAIT_MS` tanpa jawaban. Isinya "Cek lagi" dan callout "Jangan bayar ulang". Ini standar kondisi layar (error + cara pulih).

**P2 (cacat nyata, lebih ringan)**
2. `payment-return.tsx:131-139` dan `return-status.ts` (`UNKNOWN_ANSWERS` 400/401/403/404/422).
   - Untuk pesanan meja, token sesi tamu ada di `sessionStorage` (per tab), sedangkan record return ada di `localStorage`. Jika aplikasi e-wallet membuka tab browser baru, kemungkinan jawabannya 401 dan tamu melihat "Tautan ini tidak dikenali / mungkin terpotong".
   - Belum dicek di mock (hanya dibaca dari kode). Jika benar, ubah copy `invalidLead` agar mencakup "dibuka di tab atau browser lain". Langkah "jangan bayar ulang" sudah ada.
3. Fokus hilang saat layar diganti di tempat. `checkout-page.tsx:304-319` mengganti halaman dengan `GatewayOpenFailed`, dan "Pilih metode lain" mengembalikannya. Tombol yang difokus ikut hilang, fokus jatuh ke `body`.
   - Fix: pindahkan fokus ke `h1` atau `h2` layar baru. Sama untuk transisi `payment-return.tsx` fase checking ke fase lain, tetapi itu sudah punya `role=status/alert`.
4. Merek tidak konsisten. Checkout dan layar "membuka" memakai warna tenant (biru di screenshot `c2b-metode-390.png`, `c2b-membuka-390.png`). Halaman kembali (`payment-return.tsx:608-613`, `ThemeScope` tanpa `tenant`) memakai karat bawaan.
   - Tamu keluar dari halaman biru dan kembali ke halaman karat.
   - Fix: simpan tema tenant atau warna utamanya di record return (field `placeName` sudah ada), atau catat bahwa ini disengaja.
5. `ws05-payment/components/link-gateway.tsx:61-67`. Jika gagal buka di tautan bayar, hanya ada teks `role=alert`. Tidak ada tombol "Coba buka lagi" atau pilih metode lain, padahal `openPaymentUrl` bisa menolak URL. Fix: tombol coba lagi.

**P3 (taste dan kerapian)**
6. `payment-methods.tsx:226-245` dan `:311-317`. Pesan "sedang tidak tersedia, diganti ke QRIS" tidak pernah dihapus. Pesan tetap muncul setelah tamu memilih metode lain. Fix: kosongkan pesan saat `onValueChange` dipanggil.
7. `payment-methods.tsx:78-94`. Saat opsi belum dimuat, VA tampil tetapi e-wallet dan kartu tidak, lalu baris baru muncul dan tata letak meloncat. Fix: skeleton baris metode (state loading).
8. `payment-methods.tsx:233-236` dan `:258`. Aplikasi e-wallet pertama dipilih otomatis. CTA menyebut nama aplikasinya sehingga transparan, tetapi pilihan eksplisit lebih aman.
9. `payment-return.tsx:359-363` dan copy `lastChecked`. "· terakhir 0 detik lalu" diawali titik tengah, dan "0 detik" janggal. Fix: "baru saja" untuk kurang dari 3 detik, dan buang titik tengah dari string.
10. Istilah tidak seragam untuk aksi yang sama: "Periksa sekarang" (`:366`) dan "Cek lagi" (`:392`). Seragamkan.
11. Copy "keranjang". `ws05-payment-redirect.ts` (`failedLeadOrder`, `cartKept`, `expiredLeadOrder`, `cancelOrder`) menyebut "keranjang", tetapi tujuannya adalah layar "pesanan menunggu bayar" (awaiting order). Selain itu "Batal" tidak membatalkan pembayaran Duitku yang masih pending (`gateway-opening.tsx:258-264`). Fix: "Kembali ke pesanan" dan "Pilih metode lain".
12. `payment-return.tsx:162-165` dan `:436`. Jam "Diterima" memakai zona waktu perangkat, bukan zona outlet. Di checkout sudah ada helper `outletTimeZone`.
13. `payment-return.tsx:187-199`. Footer aksi tidak menempel ke bawah layar di mobile (lihat `c2b-kembali-menunggu-390.png`). Di mockup, footer menempel di bawah dan terjangkau jempol. Samakan dengan `QrFooter` atau beri tinggi minimum.
14. `payment-return.tsx:171`. `qr-glass` aktif juga di desktop (`lg:static`), jadi kaca ada di atas halaman solid. Ini meniru `DesktopHeader`, jadi boleh. Satu lapis blur di atas dan satu di bawah (mobile), masih di batas 2.
15. `payment-return.tsx:413-470`. Status `refunded` dan `partially_refunded` tampil sebagai "Lunas / Pembayaran berhasil". Kasus tepi, tetapi menyesatkan.
16. `gateway-opening.tsx:145`. `role="alert"` membungkus seluruh isi (pill, judul, nominal), jadi semuanya dibacakan. Cukup bungkus judul dan lead.
17. `gateway-opening.tsx:220-228`. Redirect otomatis 600 ms sangat singkat untuk pembaca layar. Tombol manual tetap ada, jadi tidak melanggar. Pertimbangkan 1 detik atau lebih.
18. Teks sekunder `text-sm` (14 px) di mobile: hint metode, baris `AmountPaper`, `Callout`. Standar meminta body 16 px atau lebih. Konsisten dengan layar QR lain, jadi ini catatan saja.
19. Kode mati dan komentar usang. Pesan `payment.redirect.method.ewalletHint` tidak dipakai di mana pun. Komentar `e2e/legend-1272-c2b-return.mock.spec.ts:95` ("picker sits in the phone layout and the desktop aside") salah.
20. Tombol "Coba lagi dengan DANA" (`payment-return.tsx:543-551`) hanya memakai `aria-busy` saat pending. Tidak ada indikator visual. Fix: ubah label menjadi "Membuka…".

**Beda dari mockup (`design/mockups/c2b-tamu-bayar`)**
- Tanpa foto di halaman kembali: layak. Record tidak menyimpan foto, jadi tidak ada data untuk ditampilkan.
- Tanpa ETA "Estimasi siap 10–16 menit": layak dan benar. Halaman kembali tidak punya sumber estimasi, jadi menampilkannya berarti data karangan.
- Tanpa "Lihat struk": layak jika rute struk tamu belum ada. Belum dicek apakah rutenya ada. Jika ada, tambahkan sebagai tautan tenang.

**Lulus**
- Kontras (`contrast-check`, token `[data-surface="qr"]`, tema terang saja; tema ini dikunci terang):
  - Teks utama di atas latar 14,6:1.
  - Teks redup di atas latar 6,33 dan di atas kartu 6,66.
  - Pill sukses 6,19, pill bahaya 6,74, pill peringatan 13,9.
  - Putih di atas tombol karat 6,4.
  - Border radio `--input` 3,96 dan 4,17, memenuhi 3:1 untuk komponen UI.
- Target sentuh: baris metode `min-h-14`, aplikasi e-wallet `min-h-12`, tautan teks `min-h-11`.
- Gerak: spinner memakai `motion-safe`.
- Status tidak hanya warna: semua pill punya ikon dan teks.
- Hierarki heading: satu `h1` per layar.
- Live region: `role=status/alert` di bagian judul saja. Penghitung detik tidak ikut dibacakan.
- Link gateway: https saja (`isOpenablePaymentUrl`).
- Pengujian: e2e memuat axe `wcag2a` sampai `wcag22aa`.

**Belum dicek**
- Navigasi keyboard di radio group bersarang (e-wallet).
- 320 px dan zoom 200%.
- Lighthouse dan `impeccable detect`.
- Fase "checking" dan layar kedaluwarsa di 1280 (tidak ada screenshot "memeriksa").
- Perilaku sesi tab baru (butir 2).
- Isi `localStorage` (qrToken, sessionId, nomor pesanan): saya serahkan ke architect.

## Keputusan CTO (27 Nov)
- Perbaiki: P1-1, P2-3, P2-4 (simpan tema tenant di record return), P2-5, P3 6, 7, 8 (tanpa pilihan otomatis e-wallet), 9, 10, 11, 12, 13, 15, 16, 19, 20. P2-2 digabung dengan P2-1 review architect (keadaan "Lihat status pesanan").
- Diterima apa adanya: P3 14, 17, 18.
- "Lihat struk": tambahkan sebagai tautan tenang hanya bila rute struk tamu sudah ada; bila belum, bead.
- Re-audit: ui-auditor sama, diff perbaikan saja, termasuk 320 px dan keyboard radio bersarang.

## Re-audit (27 Nov, diff d3d1daf33..cfb85301b)

LULUS dengan catatan. Semua item "Perbaiki" tertutup; keyboard radio e-wallet bersarang aman (dua tab stop, panah di grup luar).

P3 sisa: (1) 320 px belum dicek, nama e-wallet di grid 2 kolom bisa terpotong; (2) CTA disabled tanpa `aria-describedby` ke teks "pilih aplikasi"; (3) `StateHeader` alert + focusTitle bisa dibaca dua kali; (4) kontras tenant dijaga `buildTenantThemeCss(...).ok`.

Keputusan CTO: perbaiki 1-3 (grid 1 kolom < 360 px + screenshot/e2e 320, aria-describedby, satu pengumuman saja) bersama re-review P3-2 (jendela pantau 10 menit dari jawaban failed/expired pertama). Lalu gate + gabung tanpa review ulang (perubahan kecil, dicek CTO).
