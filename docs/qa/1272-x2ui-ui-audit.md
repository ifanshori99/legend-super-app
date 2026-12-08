# Audit UI X2 (legend-wasr7.18)

Cabang `ws/1272-x2ui` head 1250b71dc. ui-auditor, 27 Nov. **LULUS, 3 P2, 4 P3.** Path dasar `apps/web/src/`.

## P2
1. `features/edc-settlement-import/components/import-page.tsx:241` (`form.fileChosen` di `packages/shared/src/i18n/messages/edc-settlement-csv.ts`): hint "N baris terbaca" tampil bersama galat "Baris 3, 4 tidak dapat dibaca". Fix: "{count} baris data", sembunyikan saat ada galat baris.
2. `import-page.tsx:334-345`: hasil unggah menggantikan form tanpa pindah fokus/`aria-live`. Fix: fokus ke `edc-csv-result-title` (`tabIndex={-1}`) atau `role="status"`.
3. `day-close/day-close-screen.tsx:387-399`: `Notice` EDC selalu `warning`. Fix: semua cocok + unmatched 0 = `info`; ada `mismatch`/`no_match` = `danger`; selain itu `warning`.

## P3
4. `import-page.tsx:298-303`: breadcrumb teks biasa; jadikan `Link` ke `/kelola/pembayaran`.
5. `import-result.tsx:43-63`: tile "Tanda perlu dicek dihapus" subset dari "Cocok", jumlah tile > baris file. Tandai subset atau jadikan teks kecil.
6. `day-close/edc-settlement-lines.tsx:96,101`: label "Bank" ambigu -> "Dikonfirmasi bank"; tekankan "Selisih" bila tidak nol.
7. Screenshot belum ada untuk: cocok, selisih, tidak ada yang cocok, panel MFA, galat jaringan, loading; 390 Tutup Hari hanya satu viewport (footer sticky belum terverifikasi).

## Lolos
Kontras light/dark >= 4,5:1; status ikon + teks; "Menunggu file bank" bukan Rp 0; label terhubung FormField; angka tabular/Money; semua kondisi layar unggah ada; tombol loading tanpa ganda; step-up MFA VerifyPanel; tautan dari tab EDC hanya bila `canReconcile`; target sentuh 44 px di `padat`.

## Keputusan CTO
Perbaiki P2 1-3 dan P3 4-7 seluruhnya, digabung dengan temuan review K architect.

## Cek ulang (27 Nov)

LULUS. P2 1-3, P3 4-6 tertutup. P3-7 sebagian: screenshot 390 Tutup Hari masih satu viewport, footer sticky menutup "Selisih". Keputusan CTO: screenshot discroll ke bawah, padding bawah = tinggi footer + safe-area bila tertutup (dikerjakan).
