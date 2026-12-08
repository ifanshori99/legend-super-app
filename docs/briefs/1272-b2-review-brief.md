# Review K B2 (xhigh) + review B3 (high)

## B2 (architect xhigh, uang+akses+migrasi)
Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-b2`, diff `git diff origin/int/rc2...ws/1272-b2` (head 1284e298d). Brief: `docs/briefs/1272-b2-brief.md` (repo legend). Progres: `docs/briefs/1272-b2-progress.md` (worktree). Syarat wajib: brief bagian "Syarat wajib" + `bd show legend-wasr7.21` + `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-b1-review.md`.
Fokus: result hanya untuk commandId ke deviceId itu + field sama; hasil telat dalam tenant+outlet+terminal; lease (ttl+timeout+30s, <30s tidak kirim, DB lease tidak dialihkan sebelum waktu serah); dispatched -> unknown, tidak pernah failed; lock hilang di cloud (proses hidup, outlet berhenti, sale unknown); token perangkat (hash, cabut = putus, tidak di log, tidak lintas tenant); izin API perangkat; migrasi 0541 (CHECK BRI, FK, index, RLS bila pola repo memakai); resolver per outlet tidak merusak jalur edge; titik pasang bca_cloud cukup untuk B5a.
Tulis ke `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-b2-review.md` (Aman/P1/P2/P3, file:baris, fix).

## B3 (architect high)
Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-b3`, diff `git diff origin/int/rc2...ws/1272-b3` (head 335d00777). Brief `docs/briefs/1272-b3-brief.md`, progres `docs/briefs/1272-b3-progress.md`, desain `docs/design/edc-bridge-android.md`.
Fokus: dedupe hanya sale + hash frame + trace_conflict; replay hasil pertama; antrean unacked vs catatan dedupe; aturan hapus (48 jam & release, atau 30 hari; umur = min(monotonik+boot, dinding) = paling ketat, diterima CTO); lease ttl relatif; kirim ulang result sampai ack; token di Keystore, tidak di log; filter IP privat; parser kontrak ketat; jembatan tanpa aturan uang; fixture Kotlin = zod.
Tulis ke `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-b3-review.md`.

Keduanya: baca kode saja, jangan edit. Jawaban akhir maks 10 baris: LULUS/GAGAL + temuan.
