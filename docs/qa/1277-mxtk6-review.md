# Review K legend-mxtk6 (fix/mxtk6 92fc3b6f4): LULUS

Architect, 2 Des. `timeAfterLock` dipanggil sesudah lock terakhir di resolve (:836), cancel (:893), decide (:1536); hanya bisa memajukan waktu (→ expired/ditolak), tak pernah menyetujui. Test resolve/cancel gagal-dulu dengan jam aplikasi telat 1 jam.
Risiko diterima (P3, sudah ada sebelumnya): jam aplikasi lebih maju dari DB membuat penugasan peran dengan `valid_from` masa depan terbaca aktif lebih awal, maks sebesar selisih jam (NTP: detik).
