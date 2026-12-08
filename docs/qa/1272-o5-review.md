# Review K O5 (legend-wasr7.9)

Cabang `ws/1272-o5` head cc29c8b2c. Architect high, 27 Nov, baca saja. **LULUS dengan 1 P2, 6 P3.**

## Aman
- `__root.tsx` konteks terakhir hanya di memori, hilang saat reload; server baca ulang tiap permintaan; sesi dicabut/kedaluwarsa online tidak tertutup konteks lama; ganti akun/tenant memuat konteks baru.
- `sw.js`: origin sendiri, hanya `/assets/`, tanpa cookie, tolak redirect/opaque/`no-store`, tanpa HTML/API; cache lama dihapus saat activate.
- `close-gate`: offline tanpa form hitung kas; antrean belum kosong menahan tutup shift dan sign-out.
- API: filter `status` zod strict; `other_customer` hanya tanda + alert; uang ke laci shift terbuka; replay `duplicate`.

## P2
- `apps/web/src/components/sign-out-button.tsx:54` + `__root.tsx:59`: `lastRootContext` tidak dibuang saat sign-out; jaringan putus sesudah signOut membuat konteks/cache akun A terlihat orang berikutnya. Fix: `forgetRootContext()` sebelum `router.invalidate()`, bersihkan cache query, test.

## P3
1. `offline-navigation.ts:30`: semua `TypeError` dianggap offline. Fix: hanya `navigator.onLine === false` atau pesan fetch gagal.
2. `sw.js:86`: `trimAssets` bisa membuang aset deploy sekarang. Fix: buang dulu `/assets/` yang tidak di daftar sekarang/shell.
3. `sw.js:97`: fetch `pos-precache.json` pakai `cache: "no-cache"`.
4. `pos-offline-batch.service.ts:546`: teks alert sebut Finance padahal hanya supervisor. Fix: `alsoOwners: true` atau ubah teks.
5. `cashier-main-screen.tsx:370,385,406`: `cart.clear()` tidak reset `otherReason`. Fix: `setOtherReason(null)`.
6. `shift-api.ts:259`: loop halaman tanpa jaga. Fix: berhenti bila `nextCursor` sama.

## Keputusan CTO
Perbaiki P2 dan P3 1-6 semua (P3-4: kirim juga ke owner, aturan ketat). P2 wajib test gagal-dulu. Sign-out: buang konteks terakhir + `queryClient.clear()`. Re-review architect diff perbaikan saja.

## Re-review (27 Nov, diff cc29c8b2c..10ce42656)

LULUS. P2 dan P3 1-6 tertutup tanpa regresi. Sign-out: `forgetRootContext()` + `queryClient.clear()` sebelum `router.invalidate()` (`sign-out-button.tsx:54-55`), test di `tests/push-registration-web.test.mjs` dan `offline-navigation-context.test.ts:102`. Catatan kecil: `liveShell`/`livePos` di `sw.js:37-38` hanya di memori worker; sesudah restart chunk `/pos` yang terpangkas diambil ulang, pulih sendiri.
