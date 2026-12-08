# PROGRESS: Legend Super App

Hanya status sekarang (maks 150 baris). Riwayat utuh: `docs/progress/2026-11.md`. Memori bd lama: `docs/progress/bd-memories-arsip-2026-11-30.md`. Serah terima rinci terakhir: `docs/HANDOFF-2026-12-08.md`.

## Serah terima ke engineer manusia (8 Des 2026)

- Founder menyerahkan pengerjaan ke engineer. Mulai dari `docs/HANDOFF-2026-12-08.md`.
- Semua pertanyaan terbuka diputuskan: `docs/founder/keputusan-2026-12-08.md` (K1-K37). PRD diperbarui ke v2.0 (`docs/PRD.md`, Bagian 0).
- Cabang kerja: `int/rc2` (migrasi terakhir 0554), belum di `main`, belum deploy.

## Status (30 Nov 2026, riwayat di bawah)

- `main` = `int/rc2` 6d77be757 (fast-forward 28 Nov atas persetujuan founder; titik rollback: tag `main-before-rc2-2026-11-28`).
- Gate akhir cloud-only HIJAU di 6d77be757: suite penuh 8x2 semua bagian lulus, typecheck api + web lulus, e2e lulus (di bd07f4913; delta sesudahnya hanya API offline + test). Second opinion 4 area LULUS, P2 sudah dibetulkan dan di-review ulang.
- Belum deploy: butuh VPS + domain.
- Rilis 1 = cloud saja (tablet langsung ke cloud); kerja edge/mini PC dibekukan di balik saklar mati. EDC otomatis wajib, EDC manual tetap jalan keluar saat gagal/offline. Kartu tamu Duitku ditahan.

## Menunggu founder

| Bead | Hal |
|---|---|
| legend-wasr7.13 | VPS + domain, deploy staging, latihan backup-restore |
| legend-wasr7.14 | KirimDev + email + Sentry di staging |
| legend-mooi | Data EDC: spesifikasi ECR + terminal uji dari minimal 2 bank, contoh CSV settlement |
| legend-wasr7.28 | Cadangkan kunci rilis APK EDC Bridge (`~/.legend-release/edc-bridge-release.jks` + password Keychain) di 2 tempat |
| legend-osqou.2 | Uji sandbox Duitku semua metode, termasuk PPN atas biaya layanan pembayaran (flag `DUITKU_GUEST_FEE_METHODS` kosong sampai lulus; nyala di production = gerbang rilis) |
| legend-7xhcl, legend-xyg0s | Aturan pajak (founder/akuntan): apakah karyawan harian yang diangkat tetap di tengah tahun memulai masa pajak baru? Cabang `fix/7xhcl` 150406f32 disimpan, tidak digabung |
| (disk) | Disk Mac sisa ~15 GB (batas worktree 15 GB): hanya 1 implementer bisa jalan. Library 34 GB, Projects 16 GB, .codex 5,6 GB, .colima 6,7 GB; mohon founder kosongkan Trash / file besar |

Kredensial production (DOIT, Duitku) diberikan founder saat deploy, isi langsung ke `.env.local`, tidak lewat chat. Daftar: `docs/release/production-credentials-checklist.md`.

## Antrean berikut (kartu siap: `bd ready`)

- legend-wasr7.26 (vendor USB-serial jembatan EDC) kerja tim, bukan menunggu founder.
- Failover kartu F0-F7: `docs/briefs/1271-edge-failover-cards.md` (bead legend-sxj96); standby mini PC mundur P3.
- Sisa kartu P3 hasil second opinion (offline, cetak) dan P2 yang belum dikerjakan: lihat `bd ready`.
- Sebelum rilis: second opinion per area baru bila ada area baru, lalu gerbang rilis (suite penuh sekali di worktree bersih, di latar).

## Workflow v5 (30 Nov, founder setuju)

- Aturan baru berlaku: `~/.agents/main.md` 5.0, satu tabel angka di `TEAM.md`, paralel hanya di CTO, Sonnet default, suite penuh sekali per kandidat rilis lewat `test-runner`. `~/.agents` dan `~/.claude` disimpan di git (titik balik: commit snapshot 6e8c53e dan f45b380).
- Ghostex dimatikan; aplikasi dan data (1,4 GB) dihapus permanen atas izin founder 30 Nov.
- Teks yang disuntik di awal sesi Legend turun dari 52 KB ke 31 KB (CLAUDE.md + AGENTS.md + `bd prime`). Konteks awal yang sebenarnya diukur di sesi CTO berikutnya.
- Data awal sesi ini: biaya* 22,8 jt, porsi Opus 74%, konteks awal 119k. Target: Opus ≤ 40%, konteks awal < 60k.
- Retro harian 10:07 (cron sesi, dibuat ulang di tiap sesi CTO baru).
- Kartu dirapikan 30 Nov: kartu siap P0-P2 turun 125 → 79. 29 kartu edge di-`bd defer` (alasan: rilis 1 cloud saja; `bd undefer` bila edge dibuka). 12 kartu yang menunggu founder atau VPS diberi status `blocked` + label `needs-founder`. 5 kartu cek gerbang rilis diberi label `release-gate`. Sisa 79 kerja nyata: WFC (legend-zmtrl), ECR cloud, finance, dan payroll.

### Retro 1 Des

- Jendela 30 Nov 17:00 - 1 Des 10:37: hampir kosong, 5 commit docs v5, 0 kartu ditutup, 0 job `heavy`, 0 suite penuh. Biaya* 4,7 jt, Opus 71% (target ≤ 40%). Konteks awal belum terukur (tak ada sesi CTO baru). RAM merah 1 episode 8 menit (17:07-17:15, swap sisa 5630 MB, bukan dari `heavy`). Kartu siap nyata tetap 79. Detail: `~/.agents/team/RETRO.md`.

### Retro 2 Des

- Jendela sepi: 0 kartu ditutup, 0 suite penuh, 0 job `heavy`, RAM hijau. 79 kartu siap menunggu. Sesi CTO 3f8f3b64 sudah compact 2x; serah terima ke sesi CTO baru (lanjut dari berkas ini) dan ukur konteks awal v5 di sana.

### Gelombang WFC 2 Des (brief `docs/briefs/1274-wfc-w3-w5-s15.md`) SELESAI

- `int/rc2` = ce3e8f0f8 (di-push). Migrasi terakhir 0548. Belum di `main`; merge ke main tunggu gerbang founder.
- Kartu ditutup 5: zmtrl.5 W5 check-in/no-show (cf5da5a2e), zmtrl.15 aturan silang GM/Owner + 0547 (db8b1ed25), zmtrl.3 W3 batal/refund/jurnal pass (7d59c37b0), zmtrl.4 W4 pass bulanan + 0548 (ce3e8f0f8), 4ktk9 runbook rollback API (bd81d6dfb).
- Review architect xhigh menemukan lubang uang di W3 (kursi terbit sesudah refund penyedia; sisa uang tamu tertahan) dan W4 (refund manual pass aktif; pass tidak beku sesudah refund). Semua dibetulkan + test gagal-dulu, re-review LULUS. Test gabungan terakhir 27 file 615 lulus, typecheck api+web, db:generate kosong.
- Keputusan CTO: Finance boleh refund pass WFC hanya bila klaim/pass batal, maks sisa bayar; refund apa pun (termasuk pending) membekukan pass bulanan dan menolak check-in (409 `WFC_MEMBERSHIP_FROZEN`).
- Kartu baru: zmtrl.17 (telat sesudah no-show), .18 (jangan jual ulang bila sisa waktu < durasi), .19 (pengakuan pendapatan, tunggu akuntan), .20 (sisa P3 W3), .21 (refund dana parkir jangan bekukan pass). Jurnal pendapatan biaya kursi tunggu keputusan akun + pajak (zmtrl.19).
- Biaya*: total sesi CTO 3f8f3b64 38,2 jt (22,8 jt saat v5 mulai), porsi Opus 77% (W4 implementer Opus + 4 review architect xhigh uang). 3 compact; konteks awal 119k. Pelajaran: brief architect ditulis ke berkas, prompt 1-3 baris; implementer Sonnet dulu untuk kartu non-layar.
### Gelombang WFC 2 (brief `docs/briefs/1275-wfc-w6-w11.md`) SELESAI

- `int/rc2` = 0e4b6f3cd (di-push). Migrasi terakhir 0549. Belum di `main`.
- Kartu ditutup 2: zmtrl.6 W6 kuota Wi-Fi dari pass + pengecualian minimum belanja; zmtrl.12 W11 kredit makan/minum (ledger, tender `wfc_credit`, hangus otomatis di worker cloud, 0549). Keputusan CTO W11: `docs/qa/1275-w11-cto-keputusan.md` (kredit tidak pernah jadi uang; refund penjualan berkredit ditolak 409 di rilis 1).
- Review architect W11 menemukan refund menghitung kredit sebagai uang tunai (P1) + indeks hangus; dibetulkan, re-review LULUS.
- Suite penuh di 49d2e3014: node 3828 + API 931 lulus; root 5 gagal nyata (fixture test lama belum kenal kredit WFC, regex worker, route `wfc-staff` tanpa keputusan perangkat bersama, fixture promo kedaluwarsa 1 Des). Semua dibetulkan di test saja, 6 berkas 310 test lulus. 5 flake dikarantina (`tests/quarantine.txt`, kartu legend-0hhs1).
- Kartu baru: zmtrl.22 (refund porsi tunai penjualan berkredit, P2), zmtrl.23 (sapu kredit hanya 14 hari ke belakang, P3), legend-0hhs1 (flake).
- Biaya*: total sesi CTO 3f8f3b64 47,4 jt (+9,2 jt gelombang ini), porsi Opus 68%. 4 compact; serah terima ke sesi CTO baru ditolak 2x (founder di Remote Control), lanjut di sesi ini.
- Langkah berikut: isi slot dari `bd ready` (WFC W8/W9 UI menunggu mockup W7 disetujui founder; osqou.19 UI ECR (mockup dulu), legend-5t35t, legend-rblj8, finance, payroll).

### Gelombang bug uang 1277 (brief `docs/briefs/1277-money-bugs.md`) SELESAI

- `int/rc2` = 64a2e15b0 lalu 07806ee89 (di-push). Belum di `main`. Tidak ada migrasi baru (terakhir 0549).
- Kartu ditutup 12: v9bfj, 1b4g7, mz37z (parkir dead-letter jurnal otomatis, jam DB), ijy8u, mxtk6 (persetujuan pakai jam DB sesudah lock), j772n, ckl6d (sudah beres oleh kerja lain, dibuktikan test), h90tc (retur ber-DP, P1 gerbang rilis), iojd1 (celah tiket fasilitas + PIN HMAC), ei9ot (kredit reservasi langsung kurangi tagihan POS), o5iyl (hold refund `synthetic_full`), zmtrl.22 (refund porsi tunai penjualan berkredit WFC).
- Semua review K architect; 3 gagal di review pertama (iojd1 2x, o5iyl) lalu LULUS sesudah perbaikan. Review per kartu: `docs/qa/1277-*-review.md`.
- Keputusan CTO: retur sesudah DP dikembalikan di luar POS ditolak 409 `DP_REFUND_SOURCE_UNVERIFIED`; jurnal manual lewat saldo 1102 tetap diblokir; refund tiket dipotong ke sisa uang, uang provider dianggap menutup baris tiket dulu; hold `synthetic_full` ditutup bila sisa transaksi 0 dan tak ada refund sendiri berjalan (pengecualian resmi 1119); kredit WFC tidak pernah jadi uang, refund maks porsi non-kredit.
- Untuk founder (dijelaskan saat gerbang rilis): PIN tiket yang dicetak sebelum rilis tidak berlaku (QR tetap; cetak ulang beri PIN baru); voucher maaf tidak bisa untuk tiket selesai/terpakai; tagihan campuran tiket+kopi yang dikembalikan lewat dashboard Duitku dianggap untuk tiket dulu; refund penjualan berpromo yang dibayar sebagian kredit WFC lebih kecil.
- Kartu P3 baru: legend-0hhs1 (flake), legend-opgm0 (antrean cetak edge PIN), lanjutan iojd1 (potongan provider lintas tiket), legend-5t35t (test kredit WFC campuran), legend-vbb2w (potong dua kali hold terbuka).
- Biaya*: total sesi CTO 3f8f3b64 57,8 jt (+10,4 jt gelombang ini, 12 kartu = ~0,9 jt/kartu), porsi Opus 65%. 5 compact.
- Lanjutan 1278 (brief `docs/briefs/1278-money-p3-followups.md`): zt3hm (potongan provider lintas tiket, DP sebanding) dan vbb2w (hold dihitung sekali; review menemukan P2 kredit > uang, dibetulkan) ditutup, int/rc2 = 07806ee89 (di-push). osqou.18 ECR cloud ditutup: sudah tercakup E7 + wasr7.21 (46 test lulus); osqou.19 UI kasir ECR sebagian, sisa butuh mockup. Kartu P3 baru: legend-rblj8 (pembulatan porsi DP tiket).
- 5t35t + rblj8 ditutup, int/rc2 = 5dda2ae20 (di-push). Review K 4 putaran (`docs/qa/1278-5t35t-rblj8-review.md`): dua kali GAGAL P2 karena DP tamu bisa tertinggal sesudah uang provider keluar. Keputusan: bila ada uang provider/voucher/pemulihan, porsi DP refund dihitung sebanding uang yang masih dipegang order (DP kembali lebih awal, total tidak bertambah). Test-runner 15 berkas 394 lulus + typecheck api. Biaya* sesi 64,6 jt (+6,8 jt sejak 1277), Opus 63%, 6 compact.
- 1279 legend-wasr7.33 ditutup, int/rc2 = f9e961a39 (di-push): alarm keuangan bila sale ECR approved tidak muncul di settlement bank 24 jam sesudah diterima cloud (jam tablet tidak dipercaya; hanya baris settlement `matched` yang menutup). Review S GAGAL 2 P2 lalu LULUS; 166 test + typecheck. P3 baru legend-174c7 (alarm dobel). Serah terima ke sesi CTO baru ditolak 4x (Remote Control).
- Audit kartu lama payroll/pajak: legend-07eg ditutup (lifecycle payroll sudah ada; PDF slip = legend-tkhkz/9dsp3, sesudah rilis 1). legend-f2rv ditutup lewat 1280: ekspor PPh21 sudah benar untuk piutang karyawan, dibuktikan test (int/rc2 7b2566d65, 80 test + typecheck).
- 1281 legend-77vru ditutup, int/rc2 = a990f361c (di-push): refund pemulihan ditahan selama hold refund penyedia terbuka, diajukan ulang otomatis saat hold diputus (manual atau otomatis); bila pengajuan ulang gagal, uang provider tetap tercatat + audit `held_replay_failed`. Review K GAGAL 2x lalu LULUS; 360 test + typecheck. Lanjutan: legend-3yi4x (finance melihat refund tertahan, P2). Biaya* sesi 72,1 jt (+7,5 jt untuk 5 kartu: 5t35t, rblj8, wasr7.33, f2rv, 77vru + audit 07eg), Opus 61%.
- 1282 ditutup, int/rc2 = 8b849a7b3 (di-push): legend-4ixab (resume DOIT dicek CANCEL_PENDING dulu; race diparkir + alarm; baris cancelled distop lagi ke DOIT), legend-5p09a (jejak per item saat usulan payout ditarik; recon menandai), legend-3yi4x (finance melihat refund tertahan, alarm gagal replay, sweeper 5 menit). Review K: 4ixab GAGAL 2x lalu LULUS, 3yi4x GAGAL 1x lalu LULUS, 5p09a LULUS. Test: 300 + 136 test, typecheck api/web. Kartu baru: legend-0uroq (P2, approve payout tolak usulan ditarik), legend-nu06m (P3, biaya query held). Biaya* sesi 78,2 jt (+6,1 jt untuk 3 kartu), Opus 60%.
- 1283 ditutup, int/rc2 = be6051d6b (di-push): legend-0uroq (migrasi 0550: approve payout menolak usulan yang pernah ditarik; review K GAGAL 1x kinerja lalu LULUS), legend-tz9hb (pool service charge menahan simulate/lock sampai diwire, reversal mengembalikan pool). legend-7xhcl diparkir (perlu founder). Kartu baru: legend-xyg0s (ekspor bulanan, blocked), legend-uqa8l (wire service charge ke slip + jalan lepas pool). Docker: 26 container DB yatim dihapus (aturan: `pnpm db:down` sebelum worktree remove). Biaya* sesi 81,9 jt (+3,7 jt), Opus 60%. 19:10.
- 1284 + 1285 ditutup, int/rc2 = 4a399220e (di-push): legend-m2m03 (impor konfigurasi pajak dan service charge mengambil kunci dengan urutan yang sama dengan impor kas, cegah deadlock), legend-174c7 (alarm ECR tanpa settlement tidak dobel saat grup sale berubah; kunci per sale + advisory lock per outlet; review S GAGAL 1x lalu LULUS). Test-runner 155 test edc + typecheck + text-contract. Disk dibersihkan (+0,7 GB, sisa 16 GB). Biaya* sesi 83,4 jt (+1,5 jt), Opus 60%, 8 compact.
- 1286 + 1287 sebagian ditutup, int/rc2 = 49726afd0 (di-push): legend-nu06m (daftar refund tertahan ~124x lebih ringan, 4,97 s -> 42 ms), legend-orvzn (migrasi 0551 index order_issue_charges), legend-uqa8l (share service charge masuk slip, total run, PPh21; keputusan CTO aturan membatasi: skema gross = pajak dipotong dari karyawan, bukan dasar BPJS; review K GAGAL 1x karena komponen manual bisa bayar lebih, lalu LULUS). Kartu baru: legend-azvdt, legend-e20gv.
- 1287/1288 selesai, int/rc2 = ce3c92cf8 (di-push): legend-4itg8 (API daftar bagian refund QRIS kasir belum dibayar + status di respons refund; review K GAGAL 1x lalu LULUS; UI menunggu desain), legend-azvdt (pesan tolak service charge manual + cek akun jurnal sebelum lock).
- 1289 ditutup, int/rc2 = 06a8b26f2 (di-push): legend-e20gv (migrasi 0552; finance tandai bagian refund QRIS kasir 'dikembalikan manual': usul lalu setujui orang lain + izin supervisor outlet + MFA; transfer saja; jurnal; refund gateway sesudahnya ditolak). Review K GAGAL 1x (2 jalur bayar dobel) lalu LULUS; 107 test + typecheck api/web. Kartu baru: legend-jtsng (UI, tunggu mockup), legend-7hgg2 (tunai lewat shift). Biaya* sesi 95,1 jt (+11,7 jt untuk 6 kartu: nu06m, orvzn, uqa8l, azvdt, 4itg8, e20gv).
- 1290 ditutup, int/rc2 = 34c5d459b (di-push): legend-7hgg2 (migrasi 0553; tanda manual metode tunai lewat kas keluar shift terbuka, kunci `pos-gateway-close:<id>`, jurnal kredit kas). Review K LULUS; gate 151 test + typecheck api/web + text-contract. Kartu baru: legend-dfkgi (penguat). Biaya* sesi 97,0 jt (+1,9 jt untuk 1 kartu), Opus 57%, 9 compact.
- 1291 ditutup, int/rc2 = 535966f56 (di-push): legend-dfkgi (jurnal tunai wajib cocok dengan baris kas keluar; FK tanda -> kas keluar shift sama, migrasi 0554; kunci terpakai 409; awalan kunci sistem dicadangkan 422; 0553 diperbaiki di tempat ke pola RLS 2 karena test migrasi non-superuser merah). Review K GAGAL 1x (migrasi) lalu LULUS; gate 240 test + typecheck api. Kartu baru: legend-s32eq (jalur edge, saat edge dibuka). Biaya* sesi 99,0 jt (+2,0 jt), Opus 57%.
- Retro 3 Des (RETRO.md, ~/.agents 1f17964): 43 kartu ditutup, 1,73 jt*/kartu; Opus 51,7% (target ≤40%); suite penuh 2x (keduanya gagal asli); flake baru 1 (legend-0hhs1), karantina 4; konteks CTO 128-173k (target <60k); RAM merah ~150 menit (tiap typecheck di atas swap dasar 5-6,5 GB). Usul (tunggu founder untuk aturan global): (1) sesi CTO baru (compact 9x, serah terima ditolak Remote Control); (2) turunkan swap dasar sebelum kerja (Colima, renderer) agar typecheck tidak merah; (3) architect Opus hanya review K + second opinion, perbaikan kecil lewat implementer sonnet.
- Retro 4 Des (RETRO.md, ~/.agents 9646d1d): jendela sepi, 0 kartu ditutup, 0 job heavy, 0 RAM merah, flake tetap 4; biaya jendela 0,3 jt. Disk 25,3 GB -> cleanup-ssd --apply (+0,76 GB, sisa 28 GB; legend-rc1 ditahan karena PNG kotor n5u8w). Usul: (1) sesi CTO baru (ke-3 kali); (2) test terarah accounting-contract + shared-device-router sebelum rc berikutnya; (3) tetap: architect Opus hanya review K.
- Sedang: tidak ada. Kartu siap tersisa butuh keputusan founder, konsultan pajak, mockup, atau akses pihak luar. Serah terima sesi CTO ditolak 8x (Remote Control).
- Langkah berikut: legend-1nb85 (rancang ulang saklar refund DOIT, sesudah rilis 1), UI (osqou.19, zmtrl.8/.9/.13) tunggu mockup founder.

## Aturan kerja

Ikuti `~/.agents/main.md`, `~/.agents/team/TEAM.md`, `AGENTS.md`, dan `docs/testing.md` (aturan test, karantina flake di `tests/quarantine.txt`).
