# C4b (legend-osqou.8): layar impor settlement Duitku

Peran: ui-engineer (Opus) + backend kecil. Worktree dari `origin/int/rc2`, cabang `ws/1272-c4b`. Area: `apps/web/src/features/ws05-payment-admin/**` (kecuali dialog refund), endpoint daftar baru di `payment-admin.routes.ts` + `payment-settlement-import.service.ts` + `packages/shared/src/payment/admin.ts`.

## Konteks
- Scope: `docs/briefs/1269-scope-tambahan.md` baris 36-40 (C4a/C4b). C4a sudah ada: `importSettlement` (POST `/reconciliation/settlements`, admin.ts:1158), `reconcileSettlements` (:873), layanan `payment-settlement-import.service.ts`, `payment-settlement-emit.service.ts`, migrasi 0319.
- Pola layar: `apps/web/src/features/edc-settlement-import/` (X2, sudah lulus audit: step-up MFA, galat per baris, fokus hasil, angka dari server). Pakai pola sama, tanpa mockup baru (CTO: pola X2 sudah direview).
- `reconciliation-panel.tsx:112` masih gagal tertutup menunggu impor settlement.

## Kerjakan
1. Endpoint GET daftar settlement per outlet/periode (paginasi cursor, filter tenant+outlet di SQL, izin sama dengan impor). Kontrak zod strict + DTO. Test gagal-dulu: isolasi tenant/outlet, 403 tanpa izin.
2. Layar impor settlement Duitku di area Kelola > Pembayaran: unggah, step-up MFA, hasil (cocok, tidak cocok, sudah ada), daftar settlement terakhir. Semua angka uang dari server.
3. Sambungkan `reconciliation-panel.tsx` ke endpoint baru (hapus gagal tertutup bila data ada).
4. Teks ke katalog i18n, screenshot 390/1280 `docs/review/img/c4b-*.png` (keadaan: kosong, hasil, galat, MFA).

## Selesai bila
Pra-gate AGENTS.md lulus, test terarah via `heavy`, typecheck api+web, commit + push. Lapor maks 10 baris. Review K architect (uang) + ui-auditor menyusul.
