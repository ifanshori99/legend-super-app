# Review K migrasi 0542 (legend-wasr7.15)

Cabang `ws/wasr7-15` head 65de7f80e. Architect xhigh, 27 Nov, baca saja. **LULUS, 0 P1/P2, 3 P3.**

## Aman
Backfill ambil snapshot paling awal per (tenant, outlet, catalog_version), FK berlaku untuk semua baris; lock singkat (pola NO FORCE/FORCE); RLS tenant+outlet + trigger append-only seperti 0534; hash versi mencakup harga dan pajak; ingest baca inline dulu lalu tabel (`pos-offline-batch.service.ts:400-403`); join + FK sertakan tenant/outlet/versi; `onConflictDoNothing` + FK aman saat dua kit terbit bersamaan.

## P3
1. `apps/api/src/db/schema/pos-offline.custom.sql`: tambah RLS tabel baru dan trigger `guard_pos_offline_catalog_snapshot` (0542 baris 55-69).
2. `pos-offline-kit.test.ts:309`: test jalur inline lama: kit inline dengan harga beda dari baris tabel, ingest, buktikan harga dari inline.
3. Urutan deploy: kode lama + DB termigrasi gagal (FK kit, ingest `snapshot` null). Migrasi + deploy satu langkah, tanpa rollback aplikasi di bawah commit ini.

## Keputusan CTO
P3 1-2 dikerjakan sebelum merge (P3-2 menyangkut harga penjualan offline). P3-3 dicatat di `docs/deployment.md` (bagian rollback/urutan migrasi).
