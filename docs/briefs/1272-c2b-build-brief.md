# Brief C2b build (legend-osqou.4): web tamu e-wallet/kartu + halaman kembali

Peran: ui-engineer (Opus). Worktree `../legend-1272-c2b`, cabang `ws/1272-c2b` dari `origin/int/rc2`.

Mockup disetujui founder 27 Nov: `design/mockups/c2b-tamu-bayar/` (README = daftar layar dan keputusan desain). Bangun persis itu, **tanpa baris biaya** (biaya tamu menunggu keputusan legal founder, `docs/design/duitku-fee-passthrough.md` §0). Kartu tetap terkunci (founder: ditahan). Metode hanya tampil bila server bilang aktif (`DUITKU_ENABLED_METHODS`, C0); jangan ubah server kecuali perlu untuk halaman kembali.

Scope dan path: `docs/briefs/1269-scope-tambahan.md` bagian C2b. `ws05-payment/**`, `ws03-qr-order/components/cart/*`, rute baru `routes/_customer/bayar.kembali.tsx` (return URL tunggal tanpa token dari C2a; status hanya dari server, `resultCode` tidak dipercaya; polling dengan backoff, berhenti saat final).

Aturan: `~/.agents/team/ui-standard.md`, teks baru ke katalog text-contract, tanpa pesan server mentah, Intl id-ID, reduced motion. Test web (fail-first untuk logika status kembali), e2e mock tiap keadaan kembali (menunggu, >1 menit, berhasil, gagal, kedaluwarsa, tidak valid) + axe di 390, screenshot 390 + 1280 ke `docs/review/img/c2b-*`. Pra-gate AGENTS.md via `heavy`. Commit + push per langkah. Laporan maks 10 baris.
