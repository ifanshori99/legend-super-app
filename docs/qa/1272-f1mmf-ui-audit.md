# Audit UI: Tagih selisih (legend-1272 f1mmf)

Worktree: `/Users/ifanshori99/Projects/legend super app/legend-1272-f1mmf`, diff `b64ba29c3..d1dbe9571 -- apps/web`.
Standar: `~/.agents/team/ui-standard.md`, `DESIGN.md` (Kontras, POS), Vercel Web Interface Guidelines, anti-slop UI.
Read-only. Path di bawah relatif ke `apps/web/src/features/ws04-pos-order-detail/` (disingkat `od/`) kecuali disebut lain; teks ada di `packages/shared/src/i18n/messages/pos-issue-charge.ts` (disingkat `msg`).

Override dicatat: ikon Lucide dipakai sesuai standar; tidak ada kaca; tema light/dark mengikuti DESIGN.md (tanpa toggle).

## Ringkasan

2 P1, 7 P2, 8 P3. Yang paling mendesak: tombol "Minta supervisor menyelesaikan" melebarkan seluruh panel Penagihan di luar batas (390 dan 1280), dan baris transaksi EDC yang terkunci memudar sampai kontras 2,4:1 padahal itu informasi utama layar menunggu/belum pasti.

## P1 (cacat nyata, blok rilis)

1. **Overflow horizontal panel Penagihan saat status EDC belum pasti.** `od/components/charge-screen.tsx:729` (`<div className="grid gap-4">` tanpa track `minmax(0,1fr)`) + `apps/web/src/components/ui/button.tsx:19` (`whitespace-nowrap`) + `resolveButton` `charge-screen.tsx:341-351` (`w-full`, label "Minta supervisor menyelesaikan" + ikon). Min-content tombol melebihi lebar panel, kolom grid ikut melebar, semua anak (kotak EDC, dua Notice, Periksa status) keluar dari border panel. Bukti: `f1mmf-unknown-390.png` (teks "Rp10.000" dan kalimat "belum pasti" terpotong di tepi kanan, garis panel di x=373 sementara isi sampai 390+) dan `f1mmf-unknown-1280.png` (isi menempel ke border kanan, padding kanan hilang, `f1mmf-menunggu-edc-1280` sama). Standar: lebar 320 tanpa scroll horizontal dan tanpa teks terpotong; Vercel "flex/grid children need min-w-0". Kasir kehilangan nominal dan kalimat "minta supervisor" di layar sempit, tepat di keadaan paling genting. Perbaikan: `grid grid-cols-[minmax(0,1fr)] gap-4` di :729, dan beri tombol aksi panjang `h-auto min-h-control whitespace-normal text-balance py-3` (atau pendekkan label jadi "Minta supervisor").

2. **Baris transaksi EDC yang tidak bisa dipilih memudar ke kontras 2,4:1.** `od/components/charge-method-panels.tsx:56` (`has-disabled:opacity-60` di `Choice`) dipakai `EdcSales` :251-274 dengan `disabled={!edcSaleMatches(...)}`. Pada fase menunggu, belum pasti, ditolak, dan review, SEMUA baris disabled, jadi nama mesin, pill "Menunggu/Belum pasti" (#8f5800 di #fcf1dc = 5,26:1 normal, jadi sekitar 2,44:1 setelah opacity 60%), dan nominal ikut pudar (`f1mmf-menunggu-edc-390.png`, `f1mmf-unknown-1280.png`). Ini informasi yang justru harus dibaca kasir. Kontras token lolos (lihat bagian kontras), opacity yang merusaknya. Standar: kontras teks 4,5:1; informasi bukan kontrol mati. Perbaikan: jangan pakai opacity untuk baris informasi. Lihat P2-3: tampilkan sebagai daftar biasa, bukan radio disabled.

## P2 (defect, perbaiki sebelum gerbang B)

3. **Radio disabled dipakai sebagai daftar fakta (kontrol mati).** `charge-method-panels.tsx:234-277`, dipanggil dengan `selectedId={null}` di `charge-screen.tsx:456, 495, 652` (fase review, menunggu, pilih metode EDC). Tidak ada yang bisa dipilih, tapi tampil sebagai radio kosong tanpa alasan; pembaca layar membaca "radio, dimmed". Di fase `edc_approved` (:580) transaksi yang nominalnya tidak cocok juga disabled tanpa alasan tertulis. Standar: "tidak ada tombol mati", tombol terkunci punya alasan. Perbaikan: `ul` read-only di semua fase kecuali `edc_approved`; di fase itu tulis alasan per baris ("Nominal tidak sama dengan tagihan", "Perlu rekonsiliasi") dan pilih otomatis bila hanya ada satu yang cocok (tombol :584-594 sekarang disabled sampai kasir memilih satu-satunya baris).

4. **Pill "Belum berhasil" untuk keadaan yang belum diketahui.** `charge-screen.tsx:520-526`: cabang `failure || query.isError` selalu memberi pill `status.failed` (danger). Untuk `unknown` (jawaban tidak sampai) judul notice bilang "Status penagihan belum dapat dipastikan" tetapi pill bilang "Belum berhasil": menyesatkan, kasir bisa menagih ulang padahal uang mungkin sudah tercatat. Kasus `query.isError` tanpa `failure` (refetch latar gagal) membalik layar dari form ke "Belum berhasil" tanpa notice tentang percobaan apa pun. Perbaikan: pill terpisah "Status belum pasti" (warning) untuk `unknown` dan `query.isError`; "Belum berhasil" hanya untuk `kind === "failed"`.

5. **Menunggu dan Belum pasti memakai pill yang sama.** `charge-screen.tsx:357-359, 490-492` (`waitingPill` untuk pending dan unknown), plus pill "Menunggu" di baris EDC dan judul "Menunggu pelanggan..." (tiga kali kata yang sama di `f1mmf-menunggu-edc-390.png`). Pending (pelanggan masih di mesin) dan unknown (mungkin sudah terdebet) butuh tindakan berbeda. Perbaikan: pill header unknown = "Belum pasti" (warning, ikon beda), pending = "Menunggu pelanggan"; hapus pengulangan.

6. **Fase "Perlu supervisor" tanpa jalan keluar.** `charge-screen.tsx:449-463`: pill "Perlu supervisor", notice "Jangan terima uang lagi", tetapi hanya ada "Periksa status"; `resolveButton` tidak ada karena `resolvable` bisa null. Kasir diberi tahu perlu supervisor tapi tidak ada tombol, alur, atau siapa yang dihubungi. Standar: error menjelaskan cara pulih. Perbaikan: tambahkan langkah konkret ("Panggil supervisor ke kasir ini, tunjukkan layar ini") atau tombol yang membuka alur supervisor bila diizinkan.

7. **"Periksa status" diam saat hasilnya sama.** `charge-screen.tsx:302-314`: bila hasil baca masih menunggu/review, fungsi `return` tanpa pesan. Kasir menekan, tombol berkedip "Memeriksa status…", lalu tidak ada tanda apa pun bahwa pemeriksaan selesai dan hasilnya "masih menunggu". Perbaikan: notice `role="status"` "Sudah diperiksa pukul HH.MM. Belum ada kabar dari bank/mesin." (jam dari `query.dataUpdatedAt` lewat `Intl.DateTimeFormat`).

8. **Validasi dialog supervisor baru muncul setelah PIN 6 digit lengkap, lalu PIN dikosongkan.** `od/components/charge-resolve-dialog.tsx:242-264` + `supervisor-pin-dialog.tsx:55-72` (PIN pad memanggil `onSubmit` hanya saat 6 digit; `setFormError` memicu `clearSignal`). Field RRN/approval/nominal kosong atau salah format memberi satu pesan umum "Isi RRN, kode approval, dan nominal dari slip EDC." di bawah keypad, tanpa menunjuk field dan tanpa `aria-invalid`; supervisor mengetik ulang PIN tiap salah. Standar Form: validasi saat field ditinggalkan dan saat kirim, pesan di dekat field. Perbaikan: `error` per `FormField` (blur dan saat PIN pertama tidak lengkap), cek semua field sebelum PIN dihitung, jangan mengosongkan PIN untuk kesalahan field.

9. **Aksi utama jauh di bawah layar 390.** `charge-screen.tsx:721-734` dengan `pos-two-pane.tsx:32-44`: pada `sidePosition="end"` urutan DOM = ringkasan penggantian dulu, panel penagihan kemudian. `f1mmf-siap-bayar-390.png` menunjukkan satu layar penuh ringkasan tanpa metode pembayaran atau tombol; footer sticky baru muncul setelah panel kedua masuk. Standar: aksi utama terjangkau jempol, mobile dirancang sungguhan. Perbaikan: di bawah `md` tampilkan panel penagihan lebih dulu (`order-first md:order-none`) dan ringkasan ringkas/collapsible; jumlah selisih sudah ada di kotak "Selisih".

## P3 (saran, rasa, atau risiko kecil)

10. **Label tombol tunai memakai kata kerja yang salah.** `charge-screen.tsx:678` / `msg:40`: "Tagih selisih · Tunai Rp10.000" padahal langkahnya "uang sudah diterima, catat". Notice di atasnya bilang "Terima tunai...Pastikan uang sudah diterima". Pakai "Catat tunai diterima Rp10.000". Tidak ada konfirmasi sebelum mencatat uang; cukup bila label jelas, tapi bila ada koreksi nanti, pertimbangkan undo.

11. **Tombol footer panjang berisiko terpotong di 390 dengan nominal 6 digit.** `charge-screen.tsx:671-711` (`w-full`, `size="lg"` px-8, nowrap, ikon panah). "Kirim Rp125.000 ke mesin EDC →" dan "Tagih selisih · Tunai Rp125.000 →" melampaui isi tombol di lebar 314 px. Tidak ada screenshot 390 yang memperlihatkan footer ini. Perbaikan: sama dengan P1-1 (boleh wrap) atau label lebih pendek.

12. **Istilah teknis untuk kasir.** `msg:52, 63, 71, 81, 84, 92, 119, 141-143, 156-160`: "jawaban server", "permintaan yang sama", "Server memastikan...", "Kode QRIS dibuat dari nominal server", "Transaksi EDC dari server", "Percobaan sudah tercatat", "percobaan ditutup". Kasir tidak berpikir dalam "server" dan "percobaan". Ganti "sistem" dan "pembayaran yang tadi"; "Percobaan sudah tercatat" jadi "Pembayaran tadi sudah tercatat"; judul "Hanya Tunai yang bisa diulang" jadi "Selesaikan pembayaran tunai yang tadi dulu". Kalimat `msg:52` terlalu panjang (4 klausa), pecah menjadi dua.

13. **Tiga "Jangan" berurutan.** `msg:100, 63` pada notice Hasil EDC belum pasti: "Jangan gesek ulang... Jangan tagih ulang". Satu larangan jelas ("Jangan gesek atau tagih ulang") cukup, lalu satu kalimat langkah berikut.

14. **Dua tombol sejajar tanpa aksi utama pada layar belum pasti.** `charge-screen.tsx:328-351`: "Periksa status" dan "Minta supervisor menyelesaikan" sama-sama outline `lg w-full`, hampir sama bobotnya (`f1mmf-unknown-1280.png`). Standar: satu aksi utama, yang lain lebih tenang. Jadikan "Periksa status" tombol solid, supervisor tetap outline.

15. **Lunas muncul tanpa pengumuman layar-baca.** `charge-screen.tsx:84-104` `SuccessNotice` tanpa `role="status"`; transisi menunggu menjadi Lunas terjadi lewat polling (`charge-queries.ts:27`). Vercel: async update butuh `aria-live="polite"`. Tambahkan `role="status"`.

16. **Dialog supervisor.** (a) `charge-resolve-dialog.tsx:73-75` memilih supervisor pertama diam-diam; tampilkan sebagai pilihan sadar atau beri tahu "dipilih otomatis". (b) `charge-resolve-dialog.tsx:105-110` saat `busy` tombol Batal dan X tetap aktif tetapi tidak berbuat apa-apa; beri `disabled` dan "Memeriksa PIN…" sudah ada di pad. (c) Di 390 keypad PIN berada setelah tujuh bidang dan baru terjangkau dengan scroll (`f1mmf-resolve-supervisor-390.png` terpotong di baris angka); pertimbangkan merapatkan bidang slip atau menggulir otomatis ke keypad setelah alasan terisi. (d) Fokus awal tidak bisa dibuktikan dari screenshot: Radix memfokuskan elemen pertama (tombol X/Select), bukan bidang pertama yang perlu diisi; periksa dengan keyboard sebelum gerbang. Pad mengabaikan ketikan di INPUT/TEXTAREA (`pin-pad.tsx:51-53`), jadi angka di kolom Nominal tidak bocor ke PIN: aman.

17. **Pesan server mentah.** `charge-screen.tsx:203` (`failureText` fallback `message`), `charge-resolve-dialog.tsx:89` (`resolve.error?.message`) menampilkan teks server apa adanya; bahasanya tidak dijamin Indonesia dan jargon. Petakan kode galat dikenal ke katalog dan beri fallback Indonesia generik yang menyuruh coba lagi atau memanggil supervisor.

## Catatan lain (bukan temuan inti)

- Tautan "Kembali ke pesanan" dengan `orderId = null` (`charge-screen.tsx:61-64`) menuju `/pos/meja`; label tidak cocok dengan tujuan. Ganti "Kembali ke daftar meja" di cabang itu.
- Shell di 390 (di luar diff): judul "Kasir & operasional" membungkus dua baris dan banner "Sesi akses dukungan" sticky memakan ~190 px dari 844 (`f1mmf-unknown-390.png`: banner menutupi judul panel). Cabang `ux/customer-order-benchmark` atau tim shell yang menanganinya.
- Semua screenshot diambil di bawah banner "Sesi akses dukungan · Hanya baca" namun tombol penagihan aktif. Itu mungkin artefak mock (`legend-mock-role=all`); pastikan di sesi dukungan nyata tombol tulis dinonaktifkan dengan alasan. Layar ini tidak membaca status baca-saja.
- Bukti 390 tidak lengkap: `shot-f1mmf.mjs` memakai `fullPage` pada kontainer yang menggulir sendiri, sehingga `siap-bayar-390` tidak memperlihatkan panel Penagihan sama sekali dan tidak ada gambar 390 yang memperlihatkan pemilih metode, tombol utama, atau footer sticky. Ambil ulang dengan viewport per panel atau `locator.screenshot()`.
- Tidak ditemukan: ikon dekoratif, glow, gradien, angka karangan (data adalah fixture mock berlabel demo), emoji, kaca.

## Kontras (pasangan token, `contrast-check`)

Light (`tokens.css`): warning #8f5800/#fcf1dc 5,26; info #245bd1/#e9f0fd 5,25; success #147a41/#e4f5eb 4,77 dan /#ffffff 5,40; danger #c02c31/#fdebeb 5,01; muted-foreground #5f5b55 di putih 6,74 dan #f5f4f2 6,13; Kontras muted #3d3a35 di #f5f4f2 10,30; putih di primary #0f5e68 7,44. Semua lolos 4,5:1.
Dark: warning #f0b04f/#2f2513 7,91; info #82a9f5/#18233a 6,67; success #55c98a/#14291d 7,41; danger #f5787c/#361a1a 5,96; muted #aaa59d di #1b1a18 7,10; #04262a di #5ec2cc 7,65. Semua lolos.
Gagal hanya karena komponen: baris EDC disabled (P1-2) sekitar 2,44:1 (pill) dan 4,15:1 (teks muted pada 60% opacity).
Status selalu ikon + teks (`StatusPill`, `Notice`): lolos. Fokus: `Choice` memakai `has-focus-visible:outline-2`, tombol dan keypad `focus-visible:outline`; lolos. Target sentuh: Kontras `h-control` 60, `lg` 64, keypad 56, X dialog 56; lolos (>= 44).

## Yang diperiksa

Kode: `charge-screen.tsx`, `charge-resolve-dialog.tsx`, `charge-method-panels.tsx`, `supervisor-pin-dialog.tsx`, `pos-panel.tsx`, `pos-two-pane.tsx`, `notice.tsx`, `status-pill.tsx`, `button.tsx`, `dialog.tsx`, `pin-pad.tsx`, `charge-queries.ts` (polling), `charge-method-logic.ts` (fase), katalog teks `pos-issue-charge.ts`.
Screenshot: 10 gambar `docs/review/img/f1mmf-*` (kelimanya, 390 dan 1280).
Kondisi layar: loading (skeleton + sr-only), kosong 404, error + coba lagi, sukses, closed, stale: ada dan jelas. Offline: notice stale tersedia.
Tidak dijalankan: axe, Lighthouse, impeccable detect, uji keyboard langsung, mode gelap visual, zoom 200%, 320 px (hanya analisis kode untuk overflow).
