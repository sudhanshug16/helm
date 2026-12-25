package dev.helm.androidcontrol

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URI
import java.security.SecureRandom
import java.util.UUID

internal sealed class TranscribeOutcome {
  data class Success(val text: String, val provider: String, val polished: Boolean, val latencyMs: Long) : TranscribeOutcome()
  data class Failure(val message: String) : TranscribeOutcome()
}

internal sealed class DispatchOutcome {
  data class Success(val threadId: String, val runId: String) : DispatchOutcome()
  data class Failure(val message: String) : DispatchOutcome()
}

/**
 * JSON-RPC client for the pod's `/api/rpc`. Voice transcription uses `dictation.transcribe`; "Talk to Agent"
 * uses the canonical `run.dispatch`, which runs through AgentRuntime (Thread + AgentRun) on the pod.
 * Blocking — call from a background thread.
 */
internal object HelmPodVoiceClient {
  private const val CONNECT_TIMEOUT_MS = 10_000
  private const val TRANSCRIBE_READ_TIMEOUT_MS = 60_000
  private const val DISPATCH_READ_TIMEOUT_MS = 20_000
  private const val ID_CHARS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

  fun transcribe(config: VoiceConfig, wavBytes: ByteArray, durationMs: Long, appName: String?): TranscribeOutcome {
    val params = JSONObject()
      .put("audioBase64", Base64.encodeToString(wavBytes, Base64.NO_WRAP))
      .put("mimeType", "audio/wav")
      .put("durationMs", durationMs.coerceAtLeast(0))
    appName?.trim()?.take(120)?.takeIf { it.isNotEmpty() }?.let { params.put("appName", it) }
    return when (val response = call(config, "dictation.transcribe", params, TRANSCRIBE_READ_TIMEOUT_MS)) {
      is RpcResult.Failure -> TranscribeOutcome.Failure(response.message)
      is RpcResult.Success -> {
        val result = response.result
        val text = result.optString("text")
        if (!result.has("text")) TranscribeOutcome.Failure("Helm returned an unexpected transcription response")
        else TranscribeOutcome.Success(
          text = text,
          provider = result.optString("provider"),
          polished = result.optBoolean("polished", false),
          latencyMs = result.optLong("latencyMs", 0L)
        )
      }
    }
  }

  /** A message id in the pod's format (`msg_` + ULID). A recording keeps its id, so retrying it cannot send it twice. */
  fun newMessageId(): String {
    val now = System.currentTimeMillis()
    val time = (9 downTo 0).map { ID_CHARS[((now shr (it * 5)) and 31L).toInt()] }
    val random = ByteArray(16).also { SecureRandom().nextBytes(it) }.map { ID_CHARS[it.toInt() and 31] }
    return "msg_" + (time + random).joinToString("")
  }

  /** With the same `messageId`, the pod answers with the message it already has. Older pods ignore it. */
  fun dispatchToAgent(config: VoiceConfig, content: String, messageId: String): DispatchOutcome {
    val params = JSONObject().put("content", content).put("messageId", messageId)
    return when (val response = call(config, "run.dispatch", params, DISPATCH_READ_TIMEOUT_MS)) {
      is RpcResult.Failure -> DispatchOutcome.Failure(response.message)
      is RpcResult.Success -> {
        val threadId = response.result.optString("threadId")
        val runId = response.result.optString("runId")
        if (threadId.isEmpty() || runId.isEmpty()) DispatchOutcome.Failure("Helm returned an unexpected dispatch response")
        else DispatchOutcome.Success(threadId, runId)
      }
    }
  }

  /** Human-readable app name for dictation context (falls back to the package name). */
  fun appLabel(context: Context, packageName: String?): String? {
    if (packageName.isNullOrBlank()) return null
    return runCatching {
      val pm = context.packageManager
      pm.getApplicationLabel(pm.getApplicationInfo(packageName, 0)).toString()
    }.getOrNull()?.takeIf { it.isNotBlank() } ?: packageName
  }

  /** Local JS event (`onVoiceEvent`). Never forwarded to the pod outbox. */
  fun emitVoiceEvent(type: String, fields: Map<String, Any?> = emptyMap()) {
    val payload = fields.filterValues { it != null }.mapValues { (_, value) -> if (value is Long || value is Int) (value as Number).toDouble() else value }
    DeviceEvents.emitLocal("onVoiceEvent", payload + mapOf(
      "type" to type,
      "at" to DeviceEvents.timestamp(System.currentTimeMillis())
    ))
  }

  private sealed class RpcResult {
    class Success(val result: JSONObject) : RpcResult()
    class Failure(val message: String) : RpcResult()
  }

  private fun call(config: VoiceConfig, method: String, params: JSONObject, readTimeoutMs: Int): RpcResult {
    val body = JSONObject()
      .put("id", "android-voice-${UUID.randomUUID()}")
      .put("method", method)
      .put("params", params)
      .toString().toByteArray(Charsets.UTF_8)
    val connection = try {
      URI(config.rpcUrl).toURL().openConnection() as HttpURLConnection
    } catch (_: Exception) {
      return RpcResult.Failure("Helm pod address is invalid")
    }
    try {
      connection.requestMethod = "POST"
      connection.connectTimeout = CONNECT_TIMEOUT_MS
      connection.readTimeout = readTimeoutMs
      // Never follow redirects with a bearer token attached.
      connection.instanceFollowRedirects = false
      connection.doOutput = true
      connection.setRequestProperty("Authorization", "Bearer ${config.token}")
      connection.setRequestProperty("Content-Type", "application/json")
      connection.setRequestProperty("Accept", "application/json")
      connection.setFixedLengthStreamingMode(body.size)
      connection.outputStream.use { it.write(body) }
      val status = connection.responseCode
      val text = (if (status in 200..299) connection.inputStream else connection.errorStream)
        ?.use { it.readBytes().toString(Charsets.UTF_8) }.orEmpty()
      val json = runCatching { JSONObject(text) }.getOrNull()
      if (json != null && json.has("ok")) {
        if (json.optBoolean("ok")) {
          return RpcResult.Success(json.optJSONObject("result") ?: JSONObject())
        }
        val message = json.optJSONObject("error")?.optString("message")?.takeIf { it.isNotBlank() }
        if (message != null) return RpcResult.Failure(message.take(240))
      }
      return RpcResult.Failure(when (status) {
        401, 403 -> "Helm pod rejected this device — reconnect in the Helm app"
        404 -> "Helm pod has no RPC endpoint at this address"
        413 -> "Recording is too large to send"
        in 300..399 -> "Helm pod redirected the request — check the pod address"
        in 500..599 -> "Helm pod error ($status)"
        else -> "Helm pod returned HTTP $status"
      })
    } catch (_: SocketTimeoutException) {
      return RpcResult.Failure("Helm pod timed out")
    } catch (_: IOException) {
      return RpcResult.Failure("Can't reach your Helm pod")
    } catch (_: RuntimeException) {
      return RpcResult.Failure("Helm request failed")
    } finally {
      connection.disconnect()
    }
  }
}
