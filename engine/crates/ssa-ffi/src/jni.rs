//! JNI entry points for the Android Expo module (`expo.modules.sarauengine.NativeBridge`,
//! a Kotlin `object` with `@JvmStatic external fun`s). Feature `jni`.
//!
//! Thin layer over the C ABI: the engine pointer travels as a `jlong`, strings as Java
//! strings, the snapshot as a flat `double[]` (layout in [`SNAPSHOT_LEN`] docs). Errors are
//! the same status codes; `nativeLastError` returns the message.

use jni::JNIEnv;
use jni::objects::{JClass, JDoubleArray, JString};
use jni::sys::{jdouble, jfloat, jint, jlong, jstring};

use crate::{
    SSA_ERR_UTF8, SSA_MAX_DECKS, SsaConfig, SsaEngine, SsaOutputInfo, SsaSnapshot,
    ssa_collect_garbage, ssa_deck_jog, ssa_deck_scratch, ssa_deck_scratch_move, ssa_engine_free,
    ssa_engine_new, ssa_engine_stop, ssa_mixer_crossfader, ssa_output_info, ssa_pad_off,
    ssa_pad_on, ssa_snapshot,
};

/// Values before the decks in the flat snapshot:
/// `[deckCount, frame, sampleRate, running, masterVu, cueVu, padsVu, dspLoad, limiterGain,
///   crossfader, xruns, streamErrors, activeVoices, droppedGarbage]`.
pub(crate) const SNAPSHOT_HEADER: usize = 14;
/// Values per deck: `[loaded, playing, keylock, loopActive, ended, pfl, syncedTo,
/// positionSecs, durationSecs, rate, tempo, effectiveBpm, loopStartSecs, loopEndSecs, vu,
/// hotCue0..hotCue7, reserved]`.
pub(crate) const SNAPSHOT_DECK_STRIDE: usize = 24;
/// Length of the `double[]` passed to `nativeSnapshot`.
pub(crate) const SNAPSHOT_LEN: usize = SNAPSHOT_HEADER + SSA_MAX_DECKS * SNAPSHOT_DECK_STRIDE;

fn ptr(handle: jlong) -> *mut SsaEngine {
    handle as usize as *mut SsaEngine
}

fn java_string(env: &mut JNIEnv<'_>, s: &JString<'_>) -> Option<std::ffi::CString> {
    if s.is_null() {
        return None;
    }
    let text: String = env.get_string(s).ok()?.into();
    std::ffi::CString::new(text).ok()
}

/// Registers the process-wide Android application context before CPAL opens a device.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeInitAndroidContext(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
    context: jni::objects::JObject<'_>,
) -> jint {
    use std::sync::OnceLock;

    use crate::error::{FfiError, SSA_ERR_DEVICE, SSA_OK, guard};

    static APPLICATION_CONTEXT: OnceLock<jni::objects::GlobalRef> = OnceLock::new();

    guard(|| {
        if APPLICATION_CONTEXT.get().is_none() {
            if context.is_null() {
                return Err(FfiError::null("Android application context"));
            }
            let vm = env.get_java_vm().map_err(|error| {
                FfiError::new(
                    SSA_ERR_DEVICE,
                    format!("Cannot obtain Android Java VM: {error}"),
                )
            })?;
            let global = env.new_global_ref(context).map_err(|error| {
                FfiError::new(
                    SSA_ERR_DEVICE,
                    format!("Cannot retain Android context: {error}"),
                )
            })?;
            APPLICATION_CONTEXT.get_or_init(|| {
                // SAFETY: the JVM and global application reference live for the process.
                // OnceLock serializes initialization before any engine can use CPAL.
                unsafe {
                    ndk_context::initialize_android_context(
                        vm.get_java_vm_pointer().cast(),
                        global.as_obj().as_raw().cast(),
                    );
                }
                global
            });
        }
        Ok(SSA_OK)
    })
}

#[expect(
    clippy::cast_precision_loss,
    reason = "counters reported to the UI as doubles"
)]
fn flatten(s: &SsaSnapshot, out: &mut [f64; SNAPSHOT_LEN]) {
    out.fill(0.0);
    let head = [
        f64::from(s.deck_count),
        s.frame as f64,
        f64::from(s.sample_rate),
        f64::from(s.running),
        f64::from(s.master_vu),
        f64::from(s.cue_vu),
        f64::from(s.pads_vu),
        f64::from(s.dsp_load),
        f64::from(s.limiter_gain),
        f64::from(s.crossfader),
        s.xruns as f64,
        s.stream_errors as f64,
        f64::from(s.active_voices),
        s.dropped_garbage as f64,
    ];
    out[..SNAPSHOT_HEADER].copy_from_slice(&head);
    for (i, d) in s.decks.iter().enumerate() {
        let base = SNAPSHOT_HEADER + i * SNAPSHOT_DECK_STRIDE;
        let v = &mut out[base..base + SNAPSHOT_DECK_STRIDE];
        let fields = [
            f64::from(d.loaded),
            f64::from(d.playing),
            f64::from(d.keylock),
            f64::from(d.loop_active),
            f64::from(d.ended),
            f64::from(d.pfl),
            f64::from(d.synced_to),
            d.position_secs,
            d.duration_secs,
            d.rate,
            d.tempo,
            d.effective_bpm,
            d.loop_start_secs,
            d.loop_end_secs,
            f64::from(d.vu),
        ];
        v[..15].copy_from_slice(&fields);
        v[15..23].copy_from_slice(&d.hot_cues);
    }
}

/// `nativeNew(sampleRate, decks, pads, padVoices, economy): Long` (0 on error).
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeNew(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    sample_rate: jint,
    decks: jint,
    pads: jint,
    pad_voices: jint,
    economy: jni::sys::jboolean,
) -> jlong {
    let u = |v: jint| u32::try_from(v).unwrap_or(0);
    let cfg = SsaConfig {
        sample_rate: u(sample_rate),
        decks: u(decks),
        pads: u(pads),
        pad_voices: u(pad_voices),
        stretch_quality: u32::from(economy != 0),
        ..SsaConfig::default()
    };
    // SAFETY: valid config pointer for the duration of the call.
    let p = unsafe { ssa_engine_new(&cfg) };
    p as usize as jlong
}

/// `nativeFree(handle)`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeFree(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
) {
    // SAFETY: the Kotlin side passes a handle from `nativeNew` exactly once and drops it.
    unsafe { ssa_engine_free(ptr(handle)) };
}

/// `nativeStart(handle, routing, bufferFrames, deviceName?): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeStart(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    routing: jint,
    buffer_frames: jint,
    device: JString<'_>,
) -> jint {
    let device = java_string(&mut env, &device);
    let dev_ptr = device.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
    // SAFETY: handle from `nativeNew` (or 0 → SSA_ERR_NULL); `dev_ptr` null or a live CString.
    unsafe {
        crate::ssa_engine_start(
            ptr(handle),
            u32::try_from(routing).unwrap_or(u32::MAX),
            u32::try_from(buffer_frames).unwrap_or(0),
            dev_ptr,
        )
    }
}

/// `nativeStop(handle): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeStop(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe { ssa_engine_stop(ptr(handle)) }
}

/// `nativeCommand(handle, json, atFrame): Int` (job id for loads).
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeCommand(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    json: JString<'_>,
    at_frame: jlong,
) -> jint {
    let Some(json) = java_string(&mut env, &json) else {
        return SSA_ERR_UTF8;
    };
    // SAFETY: handle from `nativeNew` or 0; `json` is a live CString.
    unsafe { crate::ssa_engine_command_json(ptr(handle), json.as_ptr(), at_frame) }
}

/// `nativeScratch(handle, deck, rate): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeScratch(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    deck: jint,
    rate: jdouble,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe { ssa_deck_scratch(ptr(handle), u32::try_from(deck).unwrap_or(u32::MAX), rate) }
}

/// `nativeScratchMove(handle, deck, deltaSecs): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeScratchMove(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    deck: jint,
    delta_secs: jdouble,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe {
        ssa_deck_scratch_move(
            ptr(handle),
            u32::try_from(deck).unwrap_or(u32::MAX),
            delta_secs,
        )
    }
}

/// `nativeJog(handle, deck, bend): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeJog(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    deck: jint,
    bend: jdouble,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe { ssa_deck_jog(ptr(handle), u32::try_from(deck).unwrap_or(u32::MAX), bend) }
}

/// `nativeCrossfader(handle, value): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeCrossfader(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    value: jfloat,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe { ssa_mixer_crossfader(ptr(handle), value) }
}

/// `nativePadOn(handle, pad, velocity, atFrame): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePadOn(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    pad: jint,
    velocity: jfloat,
    at_frame: jlong,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe {
        ssa_pad_on(
            ptr(handle),
            u32::try_from(pad).unwrap_or(u32::MAX),
            velocity,
            at_frame,
        )
    }
}

/// `nativePadOff(handle, pad, atFrame): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePadOff(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    pad: jint,
    at_frame: jlong,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe {
        ssa_pad_off(
            ptr(handle),
            u32::try_from(pad).unwrap_or(u32::MAX),
            at_frame,
        )
    }
}

/// `nativePollEvents(handle): String?` — JSON lines, or null when none are pending.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePollEvents(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
) -> jstring {
    // SAFETY: handle from `nativeNew` or 0.
    let Some(engine) = (unsafe { ptr(handle).as_ref() }) else {
        return std::ptr::null_mut();
    };
    let mut buf = vec![0u8; 64 * 1024];
    let n = loop {
        match engine.shared.poll_events(&mut buf) {
            Ok(n) => break n,
            Err(_) if buf.len() < 16 * 1024 * 1024 => buf.resize(buf.len() * 4, 0),
            Err(_) => return std::ptr::null_mut(),
        }
    };
    if n == 0 {
        return std::ptr::null_mut();
    }
    let text = String::from_utf8_lossy(&buf[..n]);
    env.new_string(text.as_ref())
        .map_or(std::ptr::null_mut(), jni::objects::JString::into_raw)
}

/// `nativeSnapshot(handle, out: DoubleArray(SNAPSHOT_LEN)): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeSnapshot(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    out: JDoubleArray<'_>,
) -> jint {
    let mut snap = SsaSnapshot::default();
    // SAFETY: handle from `nativeNew` or 0; `snap` is a valid out pointer.
    let rc = unsafe { ssa_snapshot(ptr(handle), &mut snap) };
    if rc != crate::SSA_OK {
        return rc;
    }
    let mut flat = [0.0f64; SNAPSHOT_LEN];
    flatten(&snap, &mut flat);
    match env.set_double_array_region(&out, 0, &flat) {
        Ok(()) => crate::SSA_OK,
        Err(_) => crate::SSA_ERR_BUFFER_TOO_SMALL,
    }
}

/// `nativePeaks(handle, deck, band): FloatArray?` — null when not analysed yet.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePeaks(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    deck: jint,
    band: jint,
) -> jni::sys::jfloatArray {
    // SAFETY: handle from `nativeNew` or 0.
    let Some(engine) = (unsafe { ptr(handle).as_ref() }) else {
        return std::ptr::null_mut();
    };
    let (Ok(deck), Ok(band)) = (usize::try_from(deck), usize::try_from(band)) else {
        return std::ptr::null_mut();
    };
    let Some(peaks) = engine.shared.deck_peaks(deck) else {
        return std::ptr::null_mut();
    };
    let Some(values) = peaks.bands.get(band) else {
        return std::ptr::null_mut();
    };
    let Ok(len) = i32::try_from(values.len()) else {
        return std::ptr::null_mut();
    };
    let Ok(arr) = env.new_float_array(len) else {
        return std::ptr::null_mut();
    };
    if env.set_float_array_region(&arr, 0, values).is_err() {
        return std::ptr::null_mut();
    }
    arr.into_raw()
}

/// `nativePeaksRate(handle, deck): Double` — peak bins per second, 0 when not analysed.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePeaksRate(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    deck: jint,
) -> jdouble {
    // SAFETY: handle from `nativeNew` or 0.
    let Some(engine) = (unsafe { ptr(handle).as_ref() }) else {
        return 0.0;
    };
    usize::try_from(deck)
        .ok()
        .and_then(|d| engine.shared.deck_peaks(d))
        .map_or(0.0, |p| p.rate)
}

/// `nativeOutputInfo(handle, out: DoubleArray(8)): String?` — fills
/// `[running, sampleRate, channels, bufferFrames, routing, xruns, streamErrors, 0]`
/// and returns the device name.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeOutputInfo(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
    out: JDoubleArray<'_>,
) -> jstring {
    let mut info = SsaOutputInfo::default();
    // SAFETY: handle from `nativeNew` or 0; `info` is a valid out pointer.
    if unsafe { ssa_output_info(ptr(handle), &mut info) } != crate::SSA_OK {
        return std::ptr::null_mut();
    }
    #[expect(clippy::cast_precision_loss, reason = "counters as doubles")]
    let flat = [
        f64::from(info.running),
        f64::from(info.sample_rate),
        f64::from(info.channels),
        f64::from(info.buffer_frames),
        f64::from(info.routing),
        info.xruns as f64,
        info.stream_errors as f64,
        0.0,
    ];
    if env.set_double_array_region(&out, 0, &flat).is_err() {
        return std::ptr::null_mut();
    }
    let end = info
        .device_name
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(info.device_name.len());
    let name = String::from_utf8_lossy(&info.device_name[..end]);
    env.new_string(name.as_ref())
        .map_or(std::ptr::null_mut(), jni::objects::JString::into_raw)
}

/// `nativeCollectGarbage(handle): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeCollectGarbage(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
) -> jint {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe { ssa_collect_garbage(ptr(handle)) }
}

/// `nativeLastError(): String` — message of the last failed call on this thread.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativeLastError(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jstring {
    let msg = crate::error::with_last_error(str::to_owned);
    env.new_string(msg)
        .map_or(std::ptr::null_mut(), jni::objects::JString::into_raw)
}

/// Turns an owned library string into a Java string (null stays null).
fn take_string(env: &JNIEnv<'_>, p: *mut std::ffi::c_char) -> jstring {
    if p.is_null() {
        return std::ptr::null_mut();
    }
    // SAFETY: non-null string returned by this library, freed right after copying.
    let text = unsafe { std::ffi::CStr::from_ptr(p) }
        .to_string_lossy()
        .into_owned();
    // SAFETY: freed once.
    unsafe { crate::ssa_string_free(p) };
    env.new_string(text)
        .map_or(std::ptr::null_mut(), jni::objects::JString::into_raw)
}

/// `nativePatternValidate(astJson): Int`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePatternValidate(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    ast_json: JString<'_>,
) -> jint {
    let Some(doc) = java_string(&mut env, &ast_json) else {
        return SSA_ERR_UTF8;
    };
    // SAFETY: live CString.
    unsafe { crate::ssa_pattern_validate(doc.as_ptr()) }
}

/// `nativePatternQuery(astJson, begin, end, onsetsOnly): String?`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePatternQuery(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    ast_json: JString<'_>,
    begin: JString<'_>,
    end: JString<'_>,
    onsets_only: jni::sys::jboolean,
) -> jstring {
    let (Some(doc), Some(b), Some(e)) = (
        java_string(&mut env, &ast_json),
        java_string(&mut env, &begin),
        java_string(&mut env, &end),
    ) else {
        return std::ptr::null_mut();
    };
    // SAFETY: live CStrings.
    let p = unsafe {
        crate::ssa_pattern_query(doc.as_ptr(), b.as_ptr(), e.as_ptr(), i32::from(onsets_only))
    };
    take_string(&env, p)
}

/// `nativePatternParseMini(src): String?`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePatternParseMini(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    src: JString<'_>,
) -> jstring {
    let Some(src) = java_string(&mut env, &src) else {
        return std::ptr::null_mut();
    };
    // SAFETY: live CString.
    let p = unsafe { crate::ssa_pattern_parse_mini(src.as_ptr()) };
    take_string(&env, p)
}

/// `nativePatternPrintCode(astJson): String?`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePatternPrintCode(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    ast_json: JString<'_>,
) -> jstring {
    let Some(doc) = java_string(&mut env, &ast_json) else {
        return std::ptr::null_mut();
    };
    // SAFETY: live CString.
    let p = unsafe { crate::ssa_pattern_print_code(doc.as_ptr()) };
    take_string(&env, p)
}

/// `nativePatternCurrentCycle(handle): Double` (−1 when no pattern plays).
#[unsafe(no_mangle)]
pub extern "system" fn Java_expo_modules_sarauengine_NativeBridge_nativePatternCurrentCycle(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    handle: jlong,
) -> jdouble {
    // SAFETY: handle from `nativeNew` or 0.
    unsafe { crate::ssa_pattern_current_cycle(ptr(handle)) }
}
