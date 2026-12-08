# 1273 P2-1 review K: ws/1273-offline-stuck (eeea81fcf..b82a08f49)
LULUS. No P1/P2. Read-only, tests not run. (architect xhigh; saved by CTO, reviewer was read-only)

Checked, OK:
- Access: same guards as the batch (auth, trusted origin, tenant, acting staff, shift.cash.operate, checked again in the service). The approver must not be the requester, must hold shift.cash.approve_close at the outlet (before and after the PIN), and PIN attempts are counted with lockout (pos-offline-batch.service.ts:362-428).
- Tenant/outlet: the kit is filtered by tenant, its outlet must match the path and its run must match the sale (stuckKitOf). The device comes from the kit, not the payload.
- No order, stock, tax or journal (applySale is never called). Insert only, under the run row lock. A replay by eventId answers the stored state and overwrites nothing. Another kit's eventId gets 409.
- The tablet drops a sale only after the server answers held or ingested (queue.ts reportStuck). A network failure or wrong PIN keeps it.
- Migration 0546: the new index condition covers a subset of the rows the old one did, so it cannot fail on production data. Runs in one transaction. No other 0546 on the latest ws/int branches. Snapshot matches the schema.
- Receipt numbers: a stuck row never becomes an order or receipt; a later sale with the same number becomes number_taken held.
- shift.cash.approve_close fits: the only alternative today is a forced shift close by the same approver.

P3:
1. pos-offline-batch.service.ts:519-531: the server trusts the client's `stuck` reason. A cashier plus supervisor can turn a sale that would sync normally into held. No new power beyond void with a supervisor PIN, audited with an owner alert. Hardening: sequence_gap only if number > lastNumber+1; kit_unknown/device_refused only if the caller's registered device is not the kit's.
2. :522 + :692: reports sent out of order leave the counter behind a stored number. The batch replay does not advance it, so later sales in that run get sequence_gap. Only matters if the device becomes valid again.
3. acting-staff.ts:77: a revoked tablet in shared mode gets 401 and stays locked (known 1027 limit). Follow-up bead: check the fallback to a personal login with the queue kept.
4. pos-offline-stuck.test.ts: no test checks the supervisor/owner alert.

## Re-review (b82a08f49..db22a2b64, 27 Nov, architect xhigh)
LULUS, tanpa P1/P2. Tablet pasang ulang diterima held; perangkat dicabut 401 lalu laporan tanpa token diterima; kirim ulang menjawab yang tersimpan (cek replay sebelum `assertStillStuck`); tablet hanya menghapus penjualan bila server menjawab held/ingested (`STUCK_NOT_SETTLED`).
Sisa P3 (bead susulan):
- Tablet masih terdaftar tapi dipindah outlet: 403 batch lalu 409 `OFFLINE_SALE_NOT_STUCK`, tetap terkunci; `ownDevice` tidak cek outlet perangkat.
- Staf tanpa token perangkat (browser) + PIN supervisor masih bisa melaporkan penjualan normal sebagai kit_unknown/device_refused jadi held. Tutup: tanpa perangkat pemanggil, wajib perangkat kit tidak lagi terdaftar di outlet (`resolveDeviceOutlet`).
- P3 lama 2 (counter tertinggal pada laporan tak berurutan) dan 3 (tablet shared-mode dicabut terkunci) masih ada.
