package expo.modules.sarauengine

import android.content.Context

/**
 * JNI entry points implemented in Rust (`engine/crates/ssa-ffi/src/jni.rs`, feature `jni`),
 * shipped as `libssa_ffi.so`. The engine pointer travels as a `Long` handle (0 = none).
 * Status-returning calls give 0 / a job id on success and a negative `SSA_ERR_*` on failure.
 */
internal object NativeBridge {
  init {
    System.loadLibrary("ssa_ffi")
  }

  /** Header values before the decks in [nativeSnapshot]'s array. */
  const val SNAPSHOT_HEADER = 14
  /** Values per deck in [nativeSnapshot]'s array. */
  const val SNAPSHOT_DECK_STRIDE = 24
  const val MAX_DECKS = 4
  const val SNAPSHOT_LEN = SNAPSHOT_HEADER + MAX_DECKS * SNAPSHOT_DECK_STRIDE

  const val ROUTING_MASTER_ONLY = 0
  const val ROUTING_SPLIT_MONO = 1
  const val ROUTING_FOUR_CHANNEL = 2
  const val ERR_DEVICE = -5

  @JvmStatic external fun nativeInitAndroidContext(context: Context): Int
  @JvmStatic external fun nativeNew(sampleRate: Int, decks: Int, pads: Int, padVoices: Int, economy: Boolean): Long
  @JvmStatic external fun nativeFree(handle: Long)
  @JvmStatic external fun nativeStart(handle: Long, routing: Int, bufferFrames: Int, deviceName: String?): Int
  @JvmStatic external fun nativeStop(handle: Long): Int
  @JvmStatic external fun nativeCommand(handle: Long, json: String, atFrame: Long): Int
  @JvmStatic external fun nativeScratch(handle: Long, deck: Int, rate: Double): Int
  @JvmStatic external fun nativeScratchMove(handle: Long, deck: Int, deltaSecs: Double): Int
  @JvmStatic external fun nativeJog(handle: Long, deck: Int, bend: Double): Int
  @JvmStatic external fun nativeCrossfader(handle: Long, value: Float): Int
  @JvmStatic external fun nativePadOn(handle: Long, pad: Int, velocity: Float, atFrame: Long): Int
  @JvmStatic external fun nativePadOff(handle: Long, pad: Int, atFrame: Long): Int
  @JvmStatic external fun nativePollEvents(handle: Long): String?
  @JvmStatic external fun nativeSnapshot(handle: Long, out: DoubleArray): Int
  @JvmStatic external fun nativePeaks(handle: Long, deck: Int, band: Int): FloatArray?
  @JvmStatic external fun nativePeaksRate(handle: Long, deck: Int): Double
  @JvmStatic external fun nativeOutputInfo(handle: Long, out: DoubleArray): String?
  @JvmStatic external fun nativeCollectGarbage(handle: Long): Int
  @JvmStatic external fun nativeLastError(): String

  // Live coding (ssa-pattern). Scheduling goes through nativeCommand (patternSchedule, …).
  @JvmStatic external fun nativePatternValidate(astJson: String): Int
  @JvmStatic external fun nativePatternQuery(astJson: String, begin: String, end: String, onsetsOnly: Boolean): String?
  @JvmStatic external fun nativePatternParseMini(src: String): String?
  @JvmStatic external fun nativePatternPrintCode(astJson: String): String?
  @JvmStatic external fun nativePatternCurrentCycle(handle: Long): Double
}
