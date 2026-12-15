package dev.helm.androidcontrol

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import kotlin.math.log10
import kotlin.math.sqrt

internal class CapturedAudio(val wavBytes: ByteArray, val durationMs: Long)

/**
 * Raw 16 kHz mono 16-bit PCM capture (no AGC / noise suppression effects), matching the desktop
 * dictation pipeline. Thread-safe; `stop()` blocks for the tail drain, so call it off the main thread.
 */
internal class HelmAudioCapture {
  private val lock = Any()
  private var record: AudioRecord? = null
  private var reader: Thread? = null
  private var pcm = ByteArrayOutputStream()
  private var startedAt = 0L
  @Volatile private var reading = false
  @Volatile private var limitReached = false

  val isRecording: Boolean get() = reading

  /**
   * Starts capture. Requires RECORD_AUDIO (checked by callers). `onLevel` fires on the capture thread at
   * ~15 fps; `onLimit` fires once on the capture thread when the 120 s cap is reached — callers then `stop()`.
   */
  @SuppressLint("MissingPermission")
  fun start(onLevel: (level: Float, durationMs: Long) -> Unit, onLimit: (() -> Unit)? = null): Boolean = synchronized(lock) {
    if (reading) return true
    val minBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    if (minBuffer <= 0) return false
    val bufferSize = maxOf(minBuffer * 2, CHUNK_BYTES * 4)
    val created = open(MediaRecorder.AudioSource.VOICE_RECOGNITION, bufferSize)
      ?: open(MediaRecorder.AudioSource.MIC, bufferSize) ?: return false
    try {
      created.startRecording()
    } catch (_: RuntimeException) {
      created.release()
      return false
    }
    if (created.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
      created.release()
      return false
    }
    record = created
    pcm = ByteArrayOutputStream(SAMPLE_RATE * 2 * 10)
    limitReached = false
    startedAt = SystemClock.elapsedRealtime()
    reading = true
    val sink = pcm
    reader = Thread({ readLoop(created, sink, onLevel, onLimit) }, "helm-voice-capture").apply { start() }
    true
  }

  /** Stops after a short tail drain so trailing syllables are kept. Returns null when nothing was recording. */
  fun stop(): CapturedAudio? {
    val active = synchronized(lock) { if (reading) record else null } ?: return null
    if (!limitReached) SystemClock.sleep(STOP_TAIL_DRAIN_MS)
    synchronized(lock) {
      if (record !== active) return null
      val bytes = finish(active)
      val durationMs = bytes.size * 1_000L / (SAMPLE_RATE * 2)
      return CapturedAudio(buildWav(bytes, SAMPLE_RATE), durationMs)
    }
  }

  fun cancel() {
    synchronized(lock) { record?.let { finish(it) } }
  }

  private fun finish(active: AudioRecord): ByteArray {
    reading = false
    runCatching { active.stop() }
    reader?.let { if (it !== Thread.currentThread()) it.join(1_500) }
    active.release()
    reader = null
    record = null
    val bytes = pcm.toByteArray()
    pcm = ByteArrayOutputStream()
    return bytes
  }

  @SuppressLint("MissingPermission")
  private fun open(source: Int, bufferSize: Int): AudioRecord? {
    val created = try {
      AudioRecord(source, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferSize)
    } catch (_: RuntimeException) {
      return null
    }
    if (created.state == AudioRecord.STATE_INITIALIZED) return created
    created.release()
    return null
  }

  private fun readLoop(
    active: AudioRecord,
    sink: ByteArrayOutputStream,
    onLevel: (Float, Long) -> Unit,
    onLimit: (() -> Unit)?
  ) {
    val chunk = ByteArray(CHUNK_BYTES)
    var written = 0L
    while (reading) {
      val count = try { active.read(chunk, 0, chunk.size) } catch (_: RuntimeException) { -1 }
      if (count < 0) break
      if (count == 0) continue
      if (written + count > MAX_BYTES) {
        val allowed = (MAX_BYTES - written).toInt()
        if (allowed > 0) sink.write(chunk, 0, allowed)
        written = MAX_BYTES
        limitReached = true
        runCatching { onLevel(0f, MAX_DURATION_MS) }
        onLimit?.let { runCatching { it() } }
        break
      }
      sink.write(chunk, 0, count)
      written += count
      runCatching { onLevel(level(chunk, count), written * 1_000L / (SAMPLE_RATE * 2)) }
    }
  }

  companion object {
    const val SAMPLE_RATE = 16_000
    const val MAX_DURATION_MS = 120_000L
    const val STOP_TAIL_DRAIN_MS = 250L
    const val MIN_DURATION_MS = 300L
    // 1024 samples = 64 ms per read → ~15 level callbacks per second.
    private const val CHUNK_BYTES = 2_048
    private const val MAX_BYTES = SAMPLE_RATE * 2 * (MAX_DURATION_MS / 1_000L)

    /** Normalized loudness: -50 dBFS → 0, 0 dBFS → 1. */
    fun level(pcm: ByteArray, count: Int): Float {
      val samples = count / 2
      if (samples == 0) return 0f
      var sum = 0.0
      for (i in 0 until samples) {
        val sample = ((pcm[i * 2 + 1].toInt() shl 8) or (pcm[i * 2].toInt() and 0xff)).toShort().toDouble() / 32_768.0
        sum += sample * sample
      }
      val rms = sqrt(sum / samples)
      if (rms <= 0.0) return 0f
      return ((20.0 * log10(rms) + 50.0) / 50.0).coerceIn(0.0, 1.0).toFloat()
    }

    /** 44-byte RIFF/WAVE header + little-endian PCM16 mono payload. */
    fun buildWav(pcm: ByteArray, sampleRate: Int = SAMPLE_RATE): ByteArray {
      val channels = 1
      val bitsPerSample = 16
      val byteRate = sampleRate * channels * bitsPerSample / 8
      val out = ByteArray(44 + pcm.size)
      fun ascii(offset: Int, text: String) = text.forEachIndexed { i, c -> out[offset + i] = c.code.toByte() }
      fun int32(offset: Int, value: Int) { for (i in 0 until 4) out[offset + i] = (value shr (8 * i)).toByte() }
      fun int16(offset: Int, value: Int) { out[offset] = value.toByte(); out[offset + 1] = (value shr 8).toByte() }
      ascii(0, "RIFF")
      int32(4, 36 + pcm.size)
      ascii(8, "WAVE")
      ascii(12, "fmt ")
      int32(16, 16)
      int16(20, 1)
      int16(22, channels)
      int32(24, sampleRate)
      int32(28, byteRate)
      int16(32, channels * bitsPerSample / 8)
      int16(34, bitsPerSample)
      ascii(36, "data")
      int32(40, pcm.size)
      System.arraycopy(pcm, 0, out, 44, pcm.size)
      return out
    }
  }
}
