# Audit UI C4b (legend-osqou.8) impor settlement Duitku

Cabang `ws/1272-c4b`, head b5f4afc3d. Auditor: ui-auditor. Dasar: kode, token, 10 screenshot, `contrast-check`. Browser tidak dijalankan (P1-2 dugaan).

**Hasil: GAGAL. 2 P1, 4 P2, 6 P3.**

## Lulus

Kontras >= 5,01:1 light/dark. Label/hint/error file input lewat `FormField`. Fokus ke judul hasil setelah sukses. State loading/kosong/error/sukses ada, target 48 px. Uang lewat `Money`, dari server. 390 tanpa scroll horizontal. Galat baris CSV, 403/404/409/offline berbahasa Indonesia.

## P1

1. `settlement-lib.ts:87`, `settlement-import-page.tsx:77-80`: 422 tanpa `rowErrors` menampilkan `error.message` server (Inggris, `payment-settlement-import.service.ts:420,809`). Fix: hapus `kind:"message"`, teks Indonesia tetap; ubah `ws05-settlement-import.test.ts:71`.
2. `settlement-import-page.tsx:204,303-315`: `VerifyPanel` (`approval-verify.tsx:138`) = form di dalam form. Dugaan submit gelembung, `send()` tanpa bukti MFA, panel remount, kode hilang. Pola sama `edc-settlement-import/components/import-page.tsx:188,260`. Fix: render di luar form; bukti browser (kode benar, salah, Enter).

## P2

3. `settlement-import-page.tsx:213-301`: field bisa diubah saat MFA aktif. Fix: `<fieldset disabled={stepUp.active}>`.
4. `settlement-list.tsx:100`: `grid-cols-3` + `Money nowrap` di 390, nominal puluhan juta melebar. Fix: di bawah `sm` label kiri, nominal kanan; screenshot 390 daftar nominal besar.
5. `reconciliation-panel.tsx:113`, `settlement-import-page.tsx:110`: tautan impor tidak membawa outlet terpilih; bisa impor ke outlet salah. Fix: `?outletId=`.
6. `settlement-lib.ts:93-95`: periode ISO bercampur dengan "3 Nov, 09.15". Fix: `Intl.DateTimeFormat("id-ID")`.

## P3

7. `:322`: tombol nonaktif tanpa alasan; validasi baru setelah klik, fokus tidak ke error pertama.
8. `:181-183`: `MFA_REQUIRED` berulang tanpa pesan; sesudah `reset()` fokus ke body.
9. `settlement-lib.ts:74-89`: 401 dan 429 jatuh ke `generic`. Tambah "Sesi habis, masuk ulang" dan "Terlalu sering, tunggu N detik".
10. `ws05-settlement-import.ts`: `checks.notCsv` vs `form.fileHint` beda (.csv/.txt). Samakan.
11. 390: breadcrumb "/" menggantung (`:357`); 7 tile hasil menumpuk; label "Outlet" 1280 tidak sejajar (`:213-214`).
12. `reconciliation-panel.tsx:112-136`: tautan impor sebelum pemilih outlet di DOM; tanpa state `outlets.length === 0`; outlet belum di URL.

## Re-audit (27 Nov, b5f4afc3d..3dc3cbd3d)

LULUS. P1 1-2, P2 3-6, P3 7-10, 12, breadcrumb tertutup tanpa regresi. Fallback outlet-only benar (kontras catatan 6,38:1). P3 baru (bead): fallback lengket untuk semua 403; hint panjang menurunkan tombol di 1280; dua gaya tanggal dalam satu baris.
