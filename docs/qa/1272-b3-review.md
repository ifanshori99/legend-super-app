# Review B3 Android EDC bridge (ws/1272-b3 335d00777)

Reviewer: architect (Opus, high), 27 Nov. Baca kode saja. Hasil: **LULUS**, 0 P1, 0 P2, 6 P3.

## Aman
Dedupe hanya sale (terminal+trace + SHA-256 frame; frame beda = trace_conflict; replay jawaban pertama). Antrean unacked dan catatan sale tabel Room terpisah; ack tidak menyentuh catatan sale. Hapus 48 jam+release atau 30 hari, umur = min dua jam (monotonik di-checkpoint tiap menit). ttlMs dari saat lease tiba (monotonik). Result unacked dikirim ulang tiap sesi sampai ack. Token di Keystore AES-GCM, hanya di header upgrade, tidak di log, tidak di backup. LAN hanya IPv4 privat (parser + konektor). Parser ketat, tanpa aturan uang, fixture dari zod.

## P3
1. `data/JournalDatabase.kt:50` `markSaleDone` tanpa cek state; `:53` insert `REPLACE`: DB tidak menjaga "replay jawaban pertama". Fix: `AND state = 'in_flight'`, no-op bila sudah done.
2. `service/BridgeService.kt:140-146` `onDestroy` menutup DB tanpa menunggu perintah berjalan: crash callback, instance baru bisa buka koneksi TCP kedua ke EDC sama. Fix: `shutdownNow` + `awaitTermination` sebelum `close`.
3. `ui/SetupActivity.kt:93` + `BridgeService.kt:69`: start saat service jalan tidak apa-apa; token/URL baru sesudah REVOKED baru berlaku sesudah stop manual. Fix: restart service saat simpan.
4. `data/RoomJournalStore.kt:22`: satu baris jurnal gagal decode membuat semua resend throw, reconnect tanpa akhir. Fix: lewati baris itu, hitung.
5. `settings.gradle.kts` `gradlePluginPortal()` di luar repositori brief; `gradle-wrapper.properties` tanpa `distributionSha256Sum`.
6. `apps/api/src/test/helpers/edc-bridge-tablet.ts:413` emulator Node umur pakai jam dinding saja; app pakai min dua jam.
Catatan: void/cancel tidak dijurnal sebelum jalan (`core/BridgeCore.kt:115`); crash di tengah = tanpa result, bergantung timeout B2 -> unknown.

## Keputusan CTO 27 Nov
- P3 1-6 dibetulkan semua (1 dan 2 menyangkut satu EDC satu koneksi: wajib, test JVM gagal-dulu untuk 1; 2 test lifecycle bila bisa tanpa emulator, bila tidak: catat untuk uji lapangan B7).
- 5: hanya google() + mavenCentral(); bila plugin butuh portal, catat nama plugin dan alasan. Isi `distributionSha256Sum` dari checksum resmi Gradle.
- Void/cancel tanpa jurnal: diterima (cloud B2 menjadikan unknown lalu inquiry); tulis di docs/design/edc-bridge-android.md.
- Cek fix: re-review architect diff fix saja.

## Re-review (27 Nov, diff 335d00777..4a6fbb1cc)

LULUS. 6 P3 dan Keputusan CTO tertutup, tanpa regresi uang, dedupe, atau satu EDC satu koneksi. Gradle 9.9.2 checksum dicocokkan dengan nilai resmi.

P3 baru (tidak menahan, masuk B7):
- `RoomJournalStore.kt:20`: baris rusak tidak pernah dihapus, `hello.unackedResults` tetap tinggi, `undecodableResults` tidak ditampilkan.
- `BridgeService.kt:171`: `onDestroy` menahan main thread maks 5 s; cek di tablet asli B7.

Gate pasca-merge int/rc2: test terarah bridge 42/42 lulus; gradle 44 JVM + assembleDebug lulus (laporan engineer).
