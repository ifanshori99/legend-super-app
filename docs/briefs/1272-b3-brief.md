# B3 legend-wasr7.22: aplikasi Android "Legend EDC Bridge" + emulator jembatan Node

Peran: engineer (Opus). Worktree `/Users/ifanshori99/Projects/legend super app/legend-1272-b3`, cabang `ws/1272-b3` (dari origin/int/rc2 b6629b9b5). Tanpa migrasi.

## Baca dulu
- `/Users/ifanshori99/Projects/legend super app/legend/docs/design/edc-auto-cloud.md` (aturan aman 1-7)
- `docs/design/edc-bridge-protocol.md`, `packages/shared/src/edc/bridge.ts` (kontrak B1, sumber kebenaran pesan)
- `/Users/ifanshori99/Projects/legend super app/legend/docs/qa/1272-b1-review.md` (keputusan CTO: dedupe hanya sale, hash frame, ttlMs relatif, sale_record_release, 48 jam&release atau 30 hari)
- `bd show legend-wasr7.22` (P3: umur catatan dari jam monotonik + waktu boot, ambil yang lebih lama)
- B2 (agent cloud, WSS) sedang dibangun paralel di `ws/1272-b2`; jangan ubah kontrak shared. Bila kontrak kurang, tulis pertanyaan di progress dan laporkan.

## Alat (sudah terpasang, izin founder)
`JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home`, `ANDROID_SDK_ROOT=/opt/homebrew/share/android-commandlinetools` (platform-tools, platforms;android-35, build-tools;35.0.0), `gradle` 9.9.2. Tanpa emulator Android (jangan pasang image/emulator; tanya CTO bila perlu). Semua build Gradle lewat `heavy` (`heavy gradle ...` atau `heavy ./gradlew ...`). Unduhan dependensi Maven resmi (google(), mavenCentral()) saat build boleh; disk kosong ~18 GB, jaga > 15 GB.

## Kerjakan
1. `apps/edc-bridge-android/` (Kotlin, Gradle wrapper, minSdk 26, targetSdk 35): foreground service, WSS keluar ke API (token perangkat di EncryptedSharedPreferences/Keystore, tidak pernah di log), TCP ke EDC LAN (filter IPv4 privat sama dengan kontrak), USB-serial (usb-serial-for-android), ACK/NAK/LRC lokal, jurnal Room (antrean unacked terpisah dari catatan dedupe sale; hash SHA-256 frame; trace sama + hash beda = refused trace_conflict). Jembatan hanya pipa: tidak ada aturan uang/nominal.
2. Unit test JVM (JUnit) untuk: dedupe sale, replay hasil pertama, trace_conflict, ttlMs lease relatif, kirim ulang result sampai ack, aturan hapus catatan (48 jam DAN release, atau 30 hari; umur = max(jam monotonik+boot, jam dinding)), parse semua pesan kontrak (fixture JSON dihasilkan dari zod shared supaya Kotlin dan TS sama).
3. Emulator jembatan Node `apps/edc-bridge-emulator/` (atau `apps/api/src/test/helpers/` bila B2 sudah punya; cek cabang ws/1272-b2 dulu, jangan dobel): bicara kontrak yang sama ke API, dipakai B6 e2e. Test-nya.
4. `docs/design/edc-bridge-android.md`: cara build, pasang APK ke tablet (sideload), izin Android (foreground service, USB), langkah uji lapangan B7.
5. `.gitignore` untuk build/ dan local.properties.

## Aturan
- Pra-gate: test JVM `heavy ./gradlew test`, `heavy ./gradlew assembleDebug`, prettier/eslint untuk file TS, typecheck paket TS tersentuh lewat heavy.
- Commit lokal tiap langkah, `git push origin HEAD:refs/heads/ws/1272-b3`, progres di `docs/briefs/1272-b3-progress.md`. Jangan baca `.env*`. Jangan merge.
- Laporan akhir maks 10 baris.
