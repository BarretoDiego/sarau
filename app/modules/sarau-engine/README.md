# sarau-engine (local Expo module)

Expo module `SarauEngine` that links the Rust audio engine (`engine/crates/ssa-ffi`, C ABI in
`engine/crates/ssa-ffi/include/sarau_engine.h`) into the iOS and Android app. No audio logic lives
here or in JS (`docs/creative/audio-engine.md` §9): Swift/Kotlin forward to the C ABI, and
`src/index.ts` (`createNativeSarauEngine`) maps the app's `SarauEngine` interface onto it.

| Path | What |
|---|---|
| `src/SarauEngineModule.ts` | Types of the native module + `loadSarauEngineModule()` / `getPeaks()` |
| `src/commands.ts` | JSON command/event encoding (mirror of `ssa-ffi/src/command.rs`) |
| `src/index.ts` | `createNativeSarauEngine(mod)` → `SarauEngine` |
| `ios/` | `SarauEngineModule.swift` (Expo DSL), `SarauEngineBridge.swift` (C ABI), `AudioSessionController.swift` (AVAudioSession) |
| `android/` | `SarauEngineModule.kt` (Expo DSL), `NativeBridge.kt` (JNI → Rust `src/jni.rs`) |

## Building the native libraries (not committed)

```sh
# iOS: SarauEngine.xcframework (device arm64 + simulator arm64/x86_64) → ios/
apps/sarau/engine/scripts/build-ios.sh

# Android: jniLibs/<abi>/libssa_ffi.so (arm64-v8a, armeabi-v7a, x86_64) → android/src/main/jniLibs/
# Needs the Android NDK (ANDROID_NDK_HOME or $ANDROID_HOME/ndk/<version>) and `cargo install cargo-ndk`.
apps/sarau/engine/scripts/build-android.sh

# After changing the C ABI: regenerate and commit the header.
apps/sarau/engine/scripts/gen-header.sh
```

Then `npx expo prebuild` / `npx expo run:ios|android` from `apps/sarau/app`. Expo autolinking picks
the module up from `modules/` (no `package.json` entry needed).

## Typecheck in isolation

```sh
cd apps/sarau/app && npx tsc --noEmit -p modules/sarau-engine
```
