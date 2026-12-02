// Refund follow-up texts (back office > Pembayaran > Refund), beads legend-kfkt
// (rejected, failed, retry, unknown result) and legend-hn5q (quarantine).
// Copy follows design/mockups/pos/pos-extra-kfkt-refund.html and
// pos-extra-hn5q-karantina.html. Register as `paymentAdmin.refundFollowup`.
export const paymentRefundFollowupMessages = {
  review: "Tinjau",
  detailTitle: "Tindak lanjut refund",
  refundOrder: "Pembayaran {reference}",
  summary: "Ringkasan refund",
  amount: "Nominal",
  origin: "Metode asal",
  requestedAt: "Diajukan",
  approvedAt: "Disetujui",
  reference: "Referensi",
  requestReason: "Alasan pengajuan",
  requestedBy: "Diajukan oleh",
  decidedBy: "Diputuskan oleh",
  approvalRequestId: "No. approval",
  lastPayoutError: "Kesalahan pembayaran terakhir",
  failureReason: "Alasan kegagalan",
  rejectionReason: "Alasan penolakan",
  fundStatus: "Status dana",
  fund: {
    returned: "Sudah dikembalikan",
    notReturned: "Belum dikembalikan",
    notRefunded: "Tidak dikembalikan",
    unconfirmed: "Belum terkonfirmasi",
    inProgress: "Dalam proses",
  },
  state: {
    pending_approval: "Menunggu persetujuan",
    approved_processing: "Disetujui, diproses",
    unknown_result: "Perlu pemeriksaan",
    retryable: "Disetujui, tertunda",
    failed_final: "Gagal",
    rejected: "Ditolak",
    quarantined: "Karantina",
    completed: "Selesai",
  },
  heading: {
    pending_approval: "Tinjau permintaan",
    approved_processing: "Pengiriman sedang diproses",
    unknown_result: "Periksa status sebelum mencoba lagi",
    retryable: "Pengiriman dapat dicoba lagi",
    failed_final: "Periksa kegagalan pembayaran",
    rejected: "Pengajuan tidak disetujui",
    quarantined: "Pengiriman refund ditahan",
    completed: "Refund selesai",
  },
  evidenceMapping: {
    heading: "Menunggu pemetaan bukti",
    title: "Bukti transaksi sumber belum dipetakan",
    body: "Refund sudah disetujui, tetapi dana ini belum terhubung ke transaksi sumbernya. Pengiriman belum bisa dilanjutkan dari layar ini; hubungi tim keuangan.",
  },
  noticeTitle: {
    pending_approval: "Periksa rincian sebelum memutuskan",
    approved_processing: "Menunggu penyedia",
    unknown_result: "Hasil belum diterima",
    retryable: "Gangguan sementara",
    failed_final: "Alasan kegagalan",
    rejected: "Alasan penolakan",
    quarantined: "Pengiriman refund ditahan",
    completed: "Dana dikembalikan",
  },
  noticeBody: {
    pending_approval: "Pengembalian baru diproses setelah disetujui.",
    approved_processing:
      "Refund sudah disetujui dan sedang dikirim. Tidak ada tindakan yang perlu dilakukan.",
    unknown_result:
      "Koneksi penyedia terputus. Pengembalian mungkin sudah diproses.",
    retryable: "Pengiriman belum berhasil. Permintaan refund tetap disetujui.",
    quarantined:
      "Periksa bukti dan status di penyedia pembayaran. Pastikan hasilnya jelas sebelum memilih tindakan.",
    completed: "Refund sudah dikirim ke pelanggan.",
  },
  footnote: {
    pending_approval: "Penolakan meminta alasan dan dicatat dalam riwayat.",
    unknown_result:
      "Jangan kirim refund lain sampai hasil pengembalian ini dipastikan.",
    retryable:
      "Gunakan permintaan yang sama. Jangan buat refund lain untuk transaksi ini.",
    failed_final:
      "Kegagalan ini final. Pengajuan baru akan diperiksa kembali sebelum diproses.",
    rejected: "Penolakan bersifat final untuk pengajuan ini.",
  },
  failure: {
    rejected: "Pengajuan ditolak oleh supervisor.",
    approval_expired: "Persetujuan kedaluwarsa sebelum diputuskan.",
    provider_declined: "Penyedia mengonfirmasi pengembalian ditolak.",
    cap_exceeded: "Nominal melebihi batas refund yang diizinkan.",
    source_document: "Dokumen sumber refund tidak sesuai.",
    approver_unauthorized:
      "Persetujuan tidak lagi sah, atau karantina dilepas oleh supervisor.",
  },
  payoutError: {
    quarantined: "Persetujuan gagal diperiksa ulang; pengiriman ditahan",
    not_found: "Penyedia tidak menemukan pengembalian; mungkin sudah terkirim",
    identity_mismatch: "Jawaban penyedia tidak cocok dengan refund ini",
    manual_reconciliation: "Pengiriman berhenti; perlu rekonsiliasi manual",
    evidence_mapping: "Bukti transaksi sumber belum dipetakan",
    not_sent: "Layanan sementara tidak tersedia",
    other: "Hasil dari penyedia tidak diterima",
  },
  action: {
    approve: "Setujui refund",
    reject: "Tolak refund",
    checkStatus: "Periksa status",
    retry: "Coba lagi",
    retryLocked: "Coba lagi terkunci",
    retryLockedHint:
      "Coba lagi belum tersedia. Periksa status dulu untuk memastikan hasilnya.",
    reviewRelease: "Tinjau pelepasan",
    reviewReopen: "Tinjau buka ulang",
    close: "Tutup",
    back: "Kembali",
    backToList: "Kembali ke daftar refund",
    newRefund: "Ajukan refund baru",
    viewOrder: "Lihat pesanan",
    trail: "Jejak pemeriksaan",
    viewAll: "Lihat semua refund",
  },
  released: {
    heading: "Karantina dilepas",
  },
  trail: {
    title: "Jejak pemeriksaan",
    requested: "Refund diajukan",
    decided: "Refund diputuskan",
    escalated: "Menunggu melewati batas waktu",
    completed: "Refund selesai",
    released: "Karantina dilepas",
    reason: "Alasan: {note}",
  },
  retried: "Pengiriman dicoba lagi. Status refund diperbarui.",
  checked: "Status diperiksa. Status refund diperbarui.",
  actionFailed: "Tindakan belum berhasil. Status refund tidak berubah.",
  rejectDialog: {
    title: "Tolak refund",
    body: "Penolakan meminta alasan dan dicatat dalam riwayat.",
    reason: "Alasan penolakan",
    reasonRequired: "Tulis alasan penolakan, minimal 3 karakter.",
    submit: "Tolak refund",
    done: "Refund {reference} ditolak.",
  },
  release: {
    title: "Tinjau pelepasan karantina",
    checkTitle: "Periksa penyedia pembayaran",
    checkBody:
      "Pastikan hasil penyedia sudah jelas sebelum mengakhiri refund ini.",
    recordTitle: "Catat hasil pemeriksaan",
    body: "Pelepasan mengakhiri refund sebagai gagal dan melepas cadangan nominal refund. Tindakan dan alasan akan tercatat.",
    reason: "Alasan pelepasan",
    reasonPlaceholder:
      "Contoh: status penyedia diperiksa, belum ada pengembalian.",
    submit: "Lepas karantina",
    done: "Karantina dilepas. Refund berstatus gagal dan cadangan nominal refund telah dilepas.",
  },
  reopen: {
    title: "Buka ulang karantina",
    heading: "Kembalikan refund untuk ditinjau",
    noticeTitle: "Periksa juga status penyedia",
    body: "Refund akan kembali ke status menunggu untuk ditinjau ulang. Tindakan ini tidak memastikan dana diterima pelanggan; periksa status penyedia sebelum tindakan berikutnya.",
    reason: "Alasan buka ulang",
    reasonPlaceholder: "Contoh: ada informasi baru dari penyedia pembayaran.",
    submit: "Buka ulang karantina",
    done: "Refund dibuka ulang dan menunggu persetujuan.",
  },
  noteRequired: "Tulis alasan, 3 sampai 500 karakter.",
  maybeSent: {
    title: "Pembayaran mungkin sudah terkirim",
    body: "Server menolak pelepasan atau buka ulang karena pengiriman mungkin sudah sampai ke penyedia. Periksa status untuk memastikan hasilnya; refund tidak dikirim ulang.",
  },
  quarantine: {
    filter: "Karantina",
    title: "Refund dalam karantina",
    emptyTitle: "Tidak ada refund dalam karantina",
    emptyHint: "Refund yang perlu diperiksa akan muncul di sini.",
    needsCheck: "Perlu pemeriksaan",
  },
  // Alarm to the outlet's supervisors when a failed system refund is not filed
  // again (legend-weuo2, legend-of9kp). A parked fund is refunded per fund, not
  // per payment, so its text does not send staff to the refund screen.
  followupAlarm: {
    title: "Refund tamu perlu ditindaklanjuti",
    body: "Refund otomatis untuk tamu gagal dan tidak diajukan ulang. Rp {amount} masih menjadi hak tamu. Ajukan refund baru untuk pembayaran ini di layar refund; orang lain harus menyetujuinya.",
    bodyParkedFund:
      "Dana tamu yang diparkir sebesar Rp {amount} belum kembali ke tamu. Sistem sudah mencoba mengembalikannya dan berhenti. Selesaikan dana ini lewat daftar dana parkir: kembalikan ke tamu atau tangani secara manual.",
  },
  // Alarm when the refund of a failed order item, held by a refund hold, could
  // not be run again after finance closed the hold (legend-3yi4x).
  heldReplayAlarm: {
    title: "Refund pesanan tertahan perlu dicek",
    body: "Refund item pesanan yang ditahan hold refund gagal dijalankan ulang setelah hold ditutup. Tamu belum menerima uangnya. Sistem mencoba lagi otomatis; bila tetap tertahan, cek daftar tindak lanjut refund.",
  },
  loadError: {
    title: "Daftar refund belum dapat dimuat",
    hint: "Periksa koneksi, lalu muat ulang. Status pengembalian belum dapat dipastikan dari layar ini.",
  },
} as const;
