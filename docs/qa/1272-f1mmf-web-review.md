# Review K legend-f1mmf: web Tagih selisih + P3 (27 Nov)

Diff `b64ba29c3..d1dbe9571`, worktree `legend-1272-f1mmf`, cabang `ws/1272-f1mmf`. Baca kode saja, tidak ada test dijalankan.

Hasil: **GAGAL** (1 P1 fungsional, bukan kebocoran uang). Tidak ditemukan jalur bayar ganda.

## Aman

- Nominal: UI tidak menghitung atau mengirim nominal. Tunai mengirim `charge.amountIdr` dari server, dan `canCollect` mewajibkan sama dengan bacaan pra-kirim (`charge-screen.tsx:675`, `charge-method-logic.ts:127`). EDC start dan resolve tidak membawa nominal. Rincian memakai `amountIdr` server.
- Slip: `chargedAmountIdr` hanya bukti pembanding (`charge-resolve-dialog.tsx:250-256`). Server mencatat `sale.amountIdr` (P2 lama) dan kini mengirim alert bila nominal beda dari sale (`order-recovery-charge-pos-resolve.ts:428-433`). Test baru menguji 409, sale tetap `unknown`, tagihan tetap open, dan tepat 1 alert.
- Dua metode bersamaan: dalam satu tab ada `sending` ref dan precheck, antar tab ada kunci localStorage (`beginAttempt` conflict). Antar perangkat dijaga server (money-path guard dan advisory lock). Pemilih terkunci ke metode yang belum pasti sejak awal (a). Terminal dikunci ke terminal yang sama.
- Retry dengan key baru hanya terjadi sesudah penolakan yang pasti. Deadline, 0, 408, 409, dan 5xx tetap memakai key lama. 401/403/429 hanya mengakhiri key pada kiriman pertama. 401 acting-staff dilempar sebelum `fetch` (`client.ts`).
- Kode error server: kode yang tidak dikenal atau 5xx dibaca sebagai `unknown`, tidak pernah `failed` (`charge-logic.ts:36-40`). `NotSentError(false)` juga ditampilkan sebagai unknown.
- QRIS (c): kunci hanya terbuka bila kode server punya id lain DAN sudah berakhir tanpa bayar. Kode yang sama tetap menahan kunci. Kiriman memakai `codeFacts(read)` yang segar, bukan cache.
- Lintas tenant/outlet: query key dan scope key-store memuat outletId. Server mengembalikan 404 untuk outlet/tenant lain, dan terminal dicek per outlet oleh agent.
- Precheck (e): `readWithin` memakai AbortController 8 detik, sinyal diteruskan sampai `fetch`. Precheck yang gagal tidak mengirim apa pun dan tidak membuka kunci.
- Resolve memakai key percobaan yang sama (tanpa key baru) dan di-replay dengan aman oleh server (`recorded`/`closed` idempoten).

## P1

**P1-1. Penjualan kartu yang lebih dari 30 detik tidak bisa dicatat kasir.**
- File: `charge-hooks.ts:209-216` (deadline `COLLECT_DEADLINE_MS` = 30 detik, `charge-method-logic.ts:164`) dan `charge-key-store.ts:116-118`.
- Mengapa: agent baru menjawab sesudah transaksi di mesin selesai, dengan `EDC_SALE_TIMEOUT_MS` 120 detik (`apps/api/src/edge/edc/runtime.ts:35`). Bila tamu menempel kartu dan memasukkan PIN lebih dari 30 detik, UI menganggap hasilnya unknown dan kunci `edc:<terminal>` tetap. Jawaban yang datang belakangan dibuang, sehingga `rememberSaleKey` dan `endAttempt` tidak pernah jalan.
- Akibatnya: sesudah bank menyetujui, phase menjadi `edc_approved`. Tombol "Catat" mengirim `edc_card:<saleId>`, lalu `beginAttempt` menolak dengan conflict, layar unknown, Cek status, kembali ke `edc_approved`, dan berulang. Jalan keluarnya hanya PIN supervisor. Tidak ada uang ganda (gagal tertutup), tapi jalur utama EDC macet.
- Fix:
  1. Deadline edc_start minimal `EDC_SALE_TIMEOUT_MS` ditambah margin (mis. 150 detik). Selama menunggu, panggil `refetchQueries` agar layar `edc_waiting` muncul.
  2. Di `beginAttempt`, izinkan perpindahan `edc:` ke `edc_card:<id>` bila bacaan pra-kirim memuat sale `<id>` yang `edcSaleMatches` (sale itu satu-satunya hasil uang dari start dan dicatat sekali per sale oleh server). Teruskan daftar sale approved lewat `ChargeCodeFacts`.
  3. Tambah test node yang gagal dulu: kunci `edc:t1` lalu sale approved yang cocok, maka `edc_card:s1` tidak conflict. Sale tidak cocok atau tidak ada harus tetap conflict.

## P2

Tidak ada.

## P3

1. `charge-logic.ts:70` dan test `(b)` di `tests/ws04-pos-charge-methods.test.mjs`: 503 `EDC_AGENT_NOT_READY` pada kiriman pertama dianggap "nothing written". Padahal agent juga melempar kode ini SESUDAH baris `pending` di-commit (`agent.ts:1362`, dan `NotSentError` di `agent.ts:712`). Uang aman: mesin tidak pernah dikirimi, precheck berikutnya melihat `edc_waiting`, dan server menolak metode lain. Masalahnya, layar sempat menulis "gagal" padahal ada sale pending, dan key start hilang. Fix: setelah 503 pada kiriman pertama, akhiri key hanya bila bacaan ulang tidak memuat sale pending/unknown untuk tagihan ini. Atau server memakai kode lain untuk kasus pasca write-ahead.
2. GET dan POST tanpa batas waktu di luar precheck:
   - `checkStatus` (`charge-screen.tsx:306`) memakai `query.refetch()` dan poll query, sehingga spinner "Mengecek" bisa macet tanpa batas.
   - `useResolveChargeAttempt` (`charge-hooks.ts:350`) tanpa deadline, dan dialog sengaja tidak bisa ditutup selama `busy` (`charge-resolve-dialog.tsx:107`), sehingga layar bisa terjebak.
   - `fetchChargeTerminals` juga tanpa batas waktu.
   - Fix: bungkus dengan `readWithin`/`withDeadline`. Resolve idempoten dengan key yang sama, jadi aman membuka dialog lagi sesudah deadline.
3. `charge-resolve-dialog.tsx:73-75`: penyetuju otomatis `options[0]`. Bila daftar memuat pemanggil sendiri, server menjawab 403. Lebih baik tanpa default, atau pemanggil dikeluarkan dari daftar.
4. `charge-hooks.ts:205` dan `:293`: conflict lokal (`NotSentError(false)`) tampil sebagai "mungkin tercatat, cek status". Aman tapi menyesatkan. Beri teks "metode lain masih menunggu jawaban".
5. `ws04-pos-kasir/api.ts:681` masih berkomentar "No route sends an amount to a machine yet". Kini sudah basi.

## Test gagal-dulu

Test node baru menguji helper murni (key-store, keyAfter, readWithin) dengan benar, tapi tidak menguji hook atau integrasi layar. Test `(b)` justru mengunci asumsi P3-1. Skenario P1-1 (start timeout lalu approved) belum punya test. Test API P3 bermakna: ia mengecek status sale, status tagihan, dan payload alert.

## Keputusan CTO 27 Nov (web + audit UI docs/qa/1272-f1mmf-ui-audit.md)
- P1: batas waktu mulai EDC >= 150 s (di atas EDC_SALE_TIMEOUT 120 s); kunci `edc:<terminal>` boleh pindah ke `edc_card:<id>` hanya bila bacaan server memuat sale disetujui yang cocok (tagihan, terminal, nominal server). Test gagal-dulu.
- P3-1: paling ketat. 503 `EDC_AGENT_NOT_READY` dibaca "belum pasti": key tetap, layar baca server dulu; test (b) diubah.
- P3-2: cek status, resolve, daftar terminal pakai batas waktu; dialog resolve bisa ditutup saat menunggu (permintaan berjalan tetap dibaca ulang dari server).
- P3-3: penyetuju tidak dipilih otomatis; pemanggil tidak ada di daftar.
- P3-4, P3-5: dibetulkan.
- Audit UI: P1 dan P2 semua dibetulkan; P3 istilah kasir ("server", "percobaan", label "Tagih" tunai -> "Catat uang diterima" atau setara) dibetulkan; screenshot 390 diambil ulang sampai pemilih metode, tombol utama, footer terlihat (scroll/potong per bagian).
- Sesudah fix: re-review architect diff fix saja + cek ulang ui-auditor.
