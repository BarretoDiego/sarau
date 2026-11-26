package expo.modules.sarauengine

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.jni.NativeArrayBuffer
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class SarauStartOptions : Record {
  @Field val routing: String = "masterOnly"
  @Field val bufferFrames: Int = 0
  @Field val decks: Int = 4
  @Field val economy: Boolean = false
}

/**
 * Expo module `SarauEngine`: thin mirror of the ssa-ffi C ABI (see src/SarauEngineModule.ts).
 * The TypeScript wrapper `createNativeSarauEngine` maps it to the app's `SarauEngine`.
 * Output goes through cpal/AAudio in Rust (F0 bridge; a dedicated Oboe backend comes later).
 */
class SarauEngineModule : Module() {
  private val lock = Any()
  private var handle = 0L
  private var routing = "masterOnly"
  private var decks = 4
  private var economy = false
  @Volatile private var moduleError: String? = null
  private var inForeground = true
  private var audioFocus: AudioFocusSession? = null
  private val deckFocusRelease = DeckFocusRelease()

  private data class AudioFocusSession(
    val manager: AudioManager,
    val listener: AudioManager.OnAudioFocusChangeListener,
    val request: AudioFocusRequest?,
    /** Headphones or a Bluetooth sink went away: Android's "becoming noisy" contract asks us to pause. */
    val noisy: BroadcastReceiver,
    val receiverHost: Context,
  )

  /** Start/stop can block (device open, waiting for the audio thread): never on the JS thread. */
  private val control = Executors.newSingleThreadExecutor { Thread(it, "sarau-engine-control") }
  private val io = Executors.newCachedThreadPool { Thread(it, "sarau-engine-download") }
  private val telemetry = Executors.newSingleThreadScheduledExecutor { Thread(it, "sarau-engine-telemetry") }
  private var tickTask: ScheduledFuture<*>? = null
  private val observed = mutableSetOf<String>()
  private val snapshotBuffer = DoubleArray(NativeBridge.SNAPSHOT_LEN)

  private val context: Context
    get() = appContext.reactContext ?: throw CodedException("ERR_SARAU_CONTEXT", "React context unavailable", null)

  override fun definition() = ModuleDefinition {
    Name("SarauEngine")

    Events("onSnapshot", "onEngineEvent", "onOutputChange")

    AsyncFunction("start") { options: SarauStartOptions, promise: Promise ->
      control.execute {
        try {
          synchronized(lock) {
            routing = options.routing
            decks = options.decks.coerceIn(1, 4)
            economy = options.economy
          }
          val h = engine()
          val info = outputInfo(h)
          if (info["running"] != true) {
            check(NativeBridge.nativeStart(h, routingCode(routing), options.bufferFrames.coerceAtLeast(0), null))
          }
          promise.resolve(outputInfo(h))
        } catch (e: Exception) {
          promise.reject(CodedException("ERR_SARAU_START", e.message ?: "start failed", e))
        }
      }
    }

    AsyncFunction("stop") { promise: Promise ->
      control.execute {
        synchronized(lock) {
          silenceLocked()
          if (handle != 0L) NativeBridge.nativeStop(handle)
        }
        promise.resolve(null)
      }
    }

    AsyncFunction("setCueRouting") { name: String, promise: Promise ->
      control.execute {
        try {
          val h = current()
          if (h == 0L) {
            promise.resolve(mapOf("running" to false, "routing" to routing))
          } else {
            val before = outputInfo(h)
            if (before["running"] != true || before["routing"] == name) {
              promise.resolve(before)
            } else {
              val command = JSONObject().put("type", "setCueRouting").put("routing", name)
              if (NativeBridge.nativeCommand(h, command.toString(), -1) == 0) {
                synchronized(lock) { routing = name }
              }
              promise.resolve(outputInfo(h))
            }
          }
        } catch (e: Exception) {
          promise.reject(CodedException("ERR_SARAU_ROUTING", e.message ?: "routing failed", e))
        }
      }
    }

    Function("silence") { synchronized(lock) { silenceLocked() } }
    Function("command") { json: String, atFrame: Double ->
      val args = runCatching { JSONObject(json) }.getOrNull()
      val type = args?.optString("type")
      val startsAudio = when (type) {
        "play", "cuePress", "jumpHotCue", "scratchStart", "patternSchedule", "padOn" -> true
        "noteRepeat" -> args?.isNull("pad") == false
        else -> false
      }
      if (type == "silence") {
        synchronized(lock) { silenceLocked() }
      } else {
        call(startsAudio) {
          val frame = atFrame.toLong()
          val result = NativeBridge.nativeCommand(it, json, frame)
          if (result >= 0 && audioFocus != null) {
            when (type) {
              "play", "cue", "cuePress", "cueRelease", "jumpHotCue", "scratchStart", "scratchEnd" ->
                deckFocusRelease.onDeckCommand(type, args?.optInt("deck", -1) ?: -1, frame)
              else -> if (startsAudio) deckFocusRelease.retainFocus()
            }
          }
          result
        }
      }
    }
    Function("scratch") { deck: Int, rate: Double -> call { NativeBridge.nativeScratch(it, deck, rate) } }
    Function("scratchMove") { deck: Int, deltaSecs: Double -> call { NativeBridge.nativeScratchMove(it, deck, deltaSecs) } }
    Function("jog") { deck: Int, bend: Double -> call { NativeBridge.nativeJog(it, deck, bend) } }
    Function("crossfader") { value: Double -> call { NativeBridge.nativeCrossfader(it, value.toFloat()) } }
    Function("padOn") { pad: Int, velocity: Double, atFrame: Double ->
      call(startsAudio = true) {
        NativeBridge.nativePadOn(it, pad, velocity.toFloat(), atFrame.toLong()).also { result ->
          if (result >= 0) deckFocusRelease.retainFocus()
        }
      }
    }
    Function("padOff") { pad: Int, atFrame: Double -> call { NativeBridge.nativePadOff(it, pad, atFrame.toLong()) } }
    Function("loadDeckFile") { deck: Int, path: String, bpm: Double, firstBeatSecs: Double ->
      val json = JSONObject()
        .put("type", "loadDeckFile").put("deck", deck).put("path", filePath(path))
        .put("bpm", bpm).put("firstBeatSecs", firstBeatSecs)
      call { NativeBridge.nativeCommand(it, json.toString(), -1) }
    }
    Function("loadPadFile") { pad: Int, path: String, startSecs: Double, endSecs: Double ->
      val json = JSONObject()
        .put("type", "loadPadFile").put("pad", pad).put("path", filePath(path))
        .put("startSecs", startSecs).put("endSecs", endSecs)
      call { NativeBridge.nativeCommand(it, json.toString(), -1) }
    }

    AsyncFunction("downloadToCache") { url: String, headers: Map<String, String>, cacheKey: String, promise: Promise ->
      io.execute { download(url, headers, cacheKey, promise) }
    }

    Function("pollEvents") {
      val h = current()
      if (h == 0L) emptyList() else NativeBridge.nativePollEvents(h)?.lines()?.filter { it.isNotBlank() } ?: emptyList()
    }
    Function("snapshot") { val h = current(); if (h == 0L) null else snapshot(h, DoubleArray(NativeBridge.SNAPSHOT_LEN)) }
    Function("getPeaksRate") { deck: Int -> val h = current(); if (h == 0L) 0.0 else NativeBridge.nativePeaksRate(h, deck) }
    Function("getPeaksBand") { deck: Int, band: Int ->
      val h = current()
      val values = if (h == 0L) null else NativeBridge.nativePeaks(h, deck, band)
      val bytes = ByteBuffer.allocateDirect((values?.size ?: 0) * 4).order(ByteOrder.LITTLE_ENDIAN)
      values?.let { bytes.asFloatBuffer().put(it) }
      NativeArrayBuffer.wrap(bytes)
    }
    Function("outputInfo") { val h = current(); if (h == 0L) mapOf("running" to false, "routing" to routing) else outputInfo(h) }
    Function("lastError") { moduleError ?: NativeBridge.nativeLastError() }

    // Live coding: stateless helpers (no engine needed) + clock. Scheduling: `command` JSON.
    Function("patternValidate") { astJson: String -> NativeBridge.nativePatternValidate(astJson) }
    Function("patternQuery") { astJson: String, begin: String, end: String, onsetsOnly: Boolean ->
      NativeBridge.nativePatternQuery(astJson, begin, end, onsetsOnly)
    }
    Function("patternParseMini") { src: String -> NativeBridge.nativePatternParseMini(src) }
    Function("patternPrintCode") { astJson: String -> NativeBridge.nativePatternPrintCode(astJson) }
    Function("patternCurrentCycle") { val h = current(); if (h == 0L) -1.0 else NativeBridge.nativePatternCurrentCycle(h) }

    OnStartObserving("onSnapshot") { observe("onSnapshot", true) }
    OnStopObserving("onSnapshot") { observe("onSnapshot", false) }
    OnStartObserving("onEngineEvent") { observe("onEngineEvent", true) }
    OnStopObserving("onEngineEvent") { observe("onEngineEvent", false) }

    OnActivityEntersForeground { synchronized(lock) { inForeground = true } }
    OnActivityEntersBackground {
      synchronized(lock) {
        inForeground = false
        // No foreground service: in the background the output is silenced and focus is given
        // back, so a master recording would only collect silence (and could be killed with the
        // process). Finalise it now; JS gets `recordStopped` with reason "background" and tells
        // the user on return. Fails harmlessly when nothing is recording.
        stopRecordingLocked()
        silenceLocked()
      }
    }

    OnDestroy {
      telemetry.shutdownNow()
      control.execute {
        val h = synchronized(lock) {
          inForeground = false
          silenceLocked()
          handle.also { handle = 0L }
        }
        if (h != 0L) {
          NativeBridge.nativeStop(h)
          NativeBridge.nativeFree(h)
        }
      }
      control.shutdown()
      io.shutdown()
    }
  }

  // ----- engine lifetime ---------------------------------------------------------------

  private fun current(): Long = synchronized(lock) { handle }

  /** Creates the engine on first use at the device's native output rate. */
  private fun engine(): Long = synchronized(lock) {
    if (handle != 0L) return handle
    val applicationContext = context.applicationContext
    check(NativeBridge.nativeInitAndroidContext(applicationContext))
    val audio = applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    val rate = audio.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull() ?: 0
    // A–H occupy 128 slots, followed by the built-in drums and melodic instruments.
    val h = NativeBridge.nativeNew(rate, decks, 432, 0, economy)
    if (h == 0L) throw IllegalStateException(NativeBridge.nativeLastError())
    handle = h
    h
  }

  private fun call(startsAudio: Boolean = false, body: (Long) -> Int): Int = synchronized(lock) {
    val hadFocus = audioFocus != null
    moduleError = null
    val result = try {
      val h = engine()
      if (startsAudio && !requestAudioFocusLocked()) {
        moduleError = "Não foi possível obter o foco de áudio do Android."
        NativeBridge.ERR_DEVICE
      } else {
        body(h)
      }
    } catch (e: Exception) {
      moduleError = e.message ?: "engine unavailable"
      NativeBridge.ERR_DEVICE
    }
    if (startsAudio && !hadFocus && result < 0) abandonAudioFocusLocked()
    result
  }

  private fun stopRecordingLocked() {
    if (handle != 0L) NativeBridge.nativeCommand(handle, "{\"type\":\"recordStop\",\"reason\":\"background\"}", -1)
  }

  private fun silenceLocked(): Int {
    moduleError = null
    val result = if (handle == 0L) 0 else NativeBridge.nativeCommand(handle, "{\"type\":\"silence\"}", -1)
    abandonAudioFocusLocked()
    return result
  }

  private fun requestAudioFocusLocked(): Boolean {
    if (!inForeground) return false
    if (audioFocus != null) return true

    val manager = context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    val listener = object : AudioManager.OnAudioFocusChangeListener {
      override fun onAudioFocusChange(change: Int) {
        if (change >= 0) return
        val running = synchronized(lock) {
          // An already released session may still have a callback in the main looper.
          if (audioFocus?.listener !== this) return
          silenceLocked()
          handle != 0L && outputInfo(handle)["running"] == true
        }
        sendEvent("onOutputChange", mapOf("reason" to "focus-loss", "running" to running))
      }
    }
    val request = if (Build.VERSION.SDK_INT >= 26) {
      val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
        .build()
      AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
        .setAudioAttributes(attributes)
        .setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener(listener, Handler(Looper.getMainLooper()))
        .build()
    } else null
    @Suppress("DEPRECATION")
    val result = if (Build.VERSION.SDK_INT >= 26 && request != null) {
      manager.requestAudioFocus(request)
    } else {
      manager.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
    }
    if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
    val noisy = object : BroadcastReceiver() {
      override fun onReceive(receiverContext: Context, intent: Intent) {
        if (intent.action != AudioManager.ACTION_AUDIO_BECOMING_NOISY) return
        val running = synchronized(lock) {
          if (audioFocus?.noisy !== this) return
          silenceLocked()
          handle != 0L && outputInfo(handle)["running"] == true
        }
        sendEvent("onOutputChange", mapOf("reason" to "route-lost", "running" to running))
      }
    }
    val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
    val receiverHost = context.applicationContext
    // A protected system broadcast: the receiver is not exported to other apps.
    if (Build.VERSION.SDK_INT >= 33) {
      receiverHost.registerReceiver(noisy, filter, Context.RECEIVER_NOT_EXPORTED)
    } else {
      receiverHost.registerReceiver(noisy, filter)
    }
    audioFocus = AudioFocusSession(manager, listener, request, noisy, receiverHost)
    return true
  }

  @Suppress("DEPRECATION")
  private fun abandonAudioFocusLocked() {
    val session = audioFocus ?: return
    audioFocus = null
    deckFocusRelease.reset()
    runCatching { session.receiverHost.unregisterReceiver(session.noisy) }
    if (Build.VERSION.SDK_INT >= 26 && session.request != null) {
      session.manager.abandonAudioFocusRequest(session.request)
    } else {
      session.manager.abandonAudioFocus(session.listener)
    }
  }

  private fun check(code: Int) {
    if (code < 0) throw IllegalStateException("ssa-ffi error $code: ${NativeBridge.nativeLastError()}")
  }

  private fun routingCode(name: String) = when (name) {
    "splitMono" -> NativeBridge.ROUTING_SPLIT_MONO
    "fourChannel" -> NativeBridge.ROUTING_FOUR_CHANNEL
    else -> NativeBridge.ROUTING_MASTER_ONLY
  }

  private fun routingName(code: Int) = when (code) {
    NativeBridge.ROUTING_SPLIT_MONO -> "splitMono"
    NativeBridge.ROUTING_FOUR_CHANNEL -> "fourChannel"
    else -> "masterOnly"
  }

  private fun filePath(path: String) = if (path.startsWith("file://")) android.net.Uri.parse(path).path ?: path else path

  private fun outputInfo(h: Long): Map<String, Any?> {
    val v = DoubleArray(8)
    val name = NativeBridge.nativeOutputInfo(h, v) ?: ""
    return mapOf(
      "running" to (v[0] != 0.0),
      "sampleRate" to v[1].toInt(),
      "channels" to v[2].toInt(),
      "bufferFrames" to v[3].toInt(),
      "routing" to routingName(v[4].toInt()),
      "xruns" to v[5],
      "streamErrors" to v[6],
      "deviceName" to name,
    )
  }

  private fun snapshot(h: Long, v: DoubleArray): Map<String, Any?>? {
    if (NativeBridge.nativeSnapshot(h, v) != 0) return null
    return snapshotValues(v)
  }

  private fun snapshotValues(v: DoubleArray): Map<String, Any?> {
    val count = v[0].toInt().coerceIn(0, NativeBridge.MAX_DECKS)
    val decks = (0 until count).map { i ->
      val b = NativeBridge.SNAPSHOT_HEADER + i * NativeBridge.SNAPSHOT_DECK_STRIDE
      mapOf(
        "loaded" to (v[b] != 0.0),
        "playing" to (v[b + 1] != 0.0),
        "keylock" to (v[b + 2] != 0.0),
        "loopActive" to (v[b + 3] != 0.0),
        "ended" to (v[b + 4] != 0.0),
        "pfl" to (v[b + 5] != 0.0),
        "syncedTo" to v[b + 6].toInt(),
        "positionSecs" to v[b + 7],
        "durationSecs" to v[b + 8],
        "rate" to v[b + 9],
        "tempo" to v[b + 10],
        "effectiveBpm" to v[b + 11],
        "loopStartSecs" to v[b + 12],
        "loopEndSecs" to v[b + 13],
        "vu" to v[b + 14],
        "hotCues" to (0 until 8).map { v[b + 15 + it] },
      )
    }
    return mapOf(
      "decks" to decks,
      "frame" to v[1],
      "sampleRate" to v[2].toInt(),
      "running" to (v[3] != 0.0),
      "masterVu" to v[4],
      "cueVu" to v[5],
      "padsVu" to v[6],
      "dspLoad" to v[7],
      "limiterGain" to v[8],
      "crossfader" to v[9],
      "xruns" to v[10],
      "streamErrors" to v[11],
      "activeVoices" to v[12].toInt(),
    )
  }

  // ----- telemetry (~60 Hz) ------------------------------------------------------------

  private fun observe(event: String, on: Boolean) {
    telemetry.execute {
      if (on) observed.add(event) else observed.remove(event)
      if (observed.isEmpty()) {
        tickTask?.cancel(false)
        tickTask = null
      } else if (tickTask == null) {
        tickTask = telemetry.scheduleAtFixedRate({ tick() }, 0, 16_667, TimeUnit.MICROSECONDS)
      }
    }
  }

  private fun tick() {
    val h = current()
    if (h == 0L) return
    val notifySnapshot = "onSnapshot" in observed
    val sampled = synchronized(lock) {
      if (handle != h || (!notifySnapshot && !deckFocusRelease.pending)) false
      else if (NativeBridge.nativeSnapshot(h, snapshotBuffer) != 0) false
      else {
        if (deckFocusRelease.pending) {
          val count = snapshotBuffer[0].toInt().coerceIn(0, NativeBridge.MAX_DECKS)
          val activeDeck = (0 until count).any { i ->
            val base = NativeBridge.SNAPSHOT_HEADER + i * NativeBridge.SNAPSHOT_DECK_STRIDE
            snapshotBuffer[base + 1] != 0.0 || snapshotBuffer[base + 9] != 0.0
          }
          if (deckFocusRelease.shouldRelease(snapshotBuffer[1], activeDeck || snapshotBuffer[12] != 0.0)) {
            abandonAudioFocusLocked()
          }
        }
        true
      }
    }
    if (notifySnapshot && sampled) {
      sendEvent("onSnapshot", snapshotValues(snapshotBuffer) + ("cycle" to NativeBridge.nativePatternCurrentCycle(h)))
    }
    NativeBridge.nativePollEvents(h)?.lineSequence()?.filter { it.isNotBlank() }?.forEach {
      if (it.contains("\"type\":\"deckLoaded\"")) {
        synchronized(lock) {
          if (handle == h && audioFocus != null) deckFocusRelease.onReplacement()
        }
      }
      sendEvent("onEngineEvent", mapOf("json" to it))
    }
  }

  // ----- download cache for `url` track sources ----------------------------------------

  private fun download(url: String, headers: Map<String, String>, cacheKey: String, promise: Promise) {
    try {
      val dir = File(context.cacheDir, "sarau-tracks").apply { mkdirs() }
      val digest = MessageDigest.getInstance("SHA-256").digest(cacheKey.toByteArray()).joinToString("") { "%02x".format(it) }
      dir.listFiles()?.firstOrNull { it.isFile && it.name.startsWith("$digest.") && it.extension != "part" }?.let {
        promise.resolve(it.absolutePath)
        return
      }
      val conn = URL(url).openConnection() as HttpURLConnection
      headers.forEach { (k, v) -> conn.setRequestProperty(k, v) }
      conn.connectTimeout = 15_000
      conn.readTimeout = 60_000
      try {
        val code = conn.responseCode
        // Never put the URL in messages: OpenSubsonic URLs carry credentials.
        if (code !in 200..299) throw IllegalStateException("download failed: HTTP $code")
        val ext = extension(URL(url).path.substringAfterLast('.', ""), conn.contentType)
        val tmp = File.createTempFile("$digest-", ".part", dir)
        try {
          conn.inputStream.use { input -> tmp.outputStream().use { input.copyTo(it) } }
          val dest = File(dir, "$digest.$ext")
          if (!tmp.renameTo(dest) && !dest.isFile) throw IllegalStateException("cannot store the downloaded track")
          promise.resolve(dest.absolutePath)
        } finally {
          tmp.delete()
        }
      } finally {
        conn.disconnect()
      }
    } catch (e: Exception) {
      val message = if (e is IllegalStateException) e.message ?: "download failed" else "download failed: ${e.javaClass.simpleName}"
      promise.reject(CodedException("ERR_SARAU_DOWNLOAD", message, null))
    }
  }

  private fun extension(pathExt: String, mime: String?): String {
    val ext = pathExt.lowercase()
    if (ext in setOf("flac", "wav", "mp3", "ogg", "oga")) return ext
    return when (mime?.substringBefore(';')?.trim()?.lowercase()) {
      "audio/flac", "audio/x-flac" -> "flac"
      "audio/wav", "audio/x-wav", "audio/wave" -> "wav"
      "audio/mpeg", "audio/mp3" -> "mp3"
      "audio/ogg", "application/ogg" -> "ogg"
      else -> "audio"
    }
  }
}
