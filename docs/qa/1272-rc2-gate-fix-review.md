# Review perbaikan gate int/rc2 (27 Nov)

Diff 08f51aa69..f56a6b606 (agent S: ed33a3f76, f4a932283, 80218f321, c13359445; agent M: da185efa4, f56a6b606). Reviewer Sonnet, baca saja.

**LULUS.** Tidak ada assertion uang dilonggarkan: double_payment, payment_unallocated_funds, plafon refund, ORDER_CODE_ACTIVE tetap. Test supersede membangun kode expired + provider_final_at NULL langsung (setara supersedePending). PAY-02 kini 409 + bayar sekali (lebih ketat). Tender poin: REFUND_EXCEEDS_PAID, 0 keluar. EDC manual tanpa PIN: tercatat + needs_reconciliation; tanpa referensi tetap 422.

0541: NO FORCE/FORCE RLS di sekitar FK baru, sesuai docs/plan/contracts.md Pattern 2 dan migration-force-rls-guard. Diubah di tempat (belum di main).

Tidak ada test di-skip atau kosong. Catatan gaya: pembangun supersededBill kembar di dua file.

Keputusan CTO: aturan satu kode hidup per tautan berlaku juga di QR POS dan WFC (aman uang; kafe tetap bisa tunai/EDC, QRIS 5 menit). UX dicatat sebagai bead di bawah legend-osqou.
