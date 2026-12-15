package dev.helm.androidcontrol

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class VoiceSnippet(val trigger: String, val replacement: String)

internal data class VoiceConfig(
  val podOrigin: String,
  val token: String,
  val mode: String = HelmVoiceConfig.MODE_DICTATE,
  val agentRoleId: String? = null,
  val autoPaste: Boolean = true,
  val snippets: List<VoiceSnippet> = emptyList()
) {
  val rpcUrl: String get() = "$podOrigin/api/rpc"
  // Never print the bearer token through logs or crash reports.
  override fun toString(): String = "VoiceConfig(podOrigin=$podOrigin, mode=$mode, agentRoleId=$agentRoleId, autoPaste=$autoPaste, snippets=${snippets.size})"
}

internal data class LastRecording(val wavBytes: ByteArray, val durationMs: Long, val mode: String, val savedAt: Long)

/** Pod origin + token for the system-wide voice surfaces (IME, bubble, tile), sealed with an AndroidKeyStore AES/GCM key. */
internal object HelmVoiceConfig {
  const val MODE_DICTATE = "dictate"
  const val MODE_AGENT = "agent"
  private const val KEY_ALIAS = "helm-voice-config"
  private const val PREFS = "helm-voice-config"
  private const val SPOOL_AUDIO = "helm-last-voice.wav"
  private const val SPOOL_META = "helm-last-voice.json"
  private const val SPOOL_TTL_MS = 24 * 60 * 60 * 1_000L
  private const val MAX_SNIPPETS = 100
  private val lock = Any()

  fun configure(context: Context, settings: Map<String, Any?>?) {
    val config = settings?.let { parse(it) }
    synchronized(lock) {
      write(context, config)
      if (config == null) clearLastRecording(context)
    }
  }

  fun read(context: Context): VoiceConfig? = synchronized(lock) { readLocked(context) }

  fun isConfigured(context: Context): Boolean = read(context) != null

  fun setMode(context: Context, mode: String): VoiceConfig? = synchronized(lock) {
    require(mode == MODE_DICTATE || mode == MODE_AGENT) { "Voice mode must be dictate or agent" }
    val current = readLocked(context) ?: return null
    val next = current.copy(mode = mode)
    if (next != current) write(context, next)
    next
  }

  /** Normalizes `https://pod.example`, `https://pod.example/` and `https://pod.example/api/rpc` to an origin. */
  fun normalizeOrigin(value: String): String? {
    val url = runCatching { URI(value.trim()) }.getOrNull() ?: return null
    val host = url.host?.lowercase() ?: return null
    if (url.rawUserInfo != null || url.rawQuery != null || url.rawFragment != null) return null
    val path = url.rawPath.orEmpty().trimEnd('/')
    if (path.isNotEmpty() && path != "/api/rpc") return null
    val secure = url.scheme == "https"
    if (!secure && !(url.scheme == "http" && privateHost(host))) return null
    val port = if (url.port == -1) "" else ":${url.port}"
    return "${url.scheme}://$host$port"
  }

  private fun privateHost(host: String): Boolean {
    if (host == "localhost" || host == "[::1]") return true
    val parts = host.split('.').map { it.toIntOrNull()?.takeIf { n -> n in 0..255 } ?: return false }
    if (parts.size != 4) return false
    val (first, second) = parts
    return first == 10 || first == 127 || (first == 192 && second == 168) ||
      (first == 172 && second in 16..31) || (first == 100 && second in 64..127)
  }

  private fun parse(settings: Map<String, Any?>): VoiceConfig {
    val rawOrigin = settings["podOrigin"] as? String ?: error("Pod origin is required")
    val origin = normalizeOrigin(rawOrigin) ?: error("Use an HTTPS or private-IP pod origin for Helm Voice")
    val token = settings["token"] as? String ?: error("Pod token is required")
    require(token.isNotBlank() && token.none { it.isWhitespace() }) { "Pod token is invalid" }
    val mode = (settings["mode"] as? String) ?: MODE_DICTATE
    require(mode == MODE_DICTATE || mode == MODE_AGENT) { "Voice mode must be dictate or agent" }
    val role = (settings["agentRoleId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
    require(role == null || role.length <= 120) { "Agent role id is too long" }
    val snippets = (settings["snippets"] as? List<*>).orEmpty().mapNotNull { entry ->
      val map = entry as? Map<*, *> ?: return@mapNotNull null
      val trigger = (map["trigger"] as? String)?.trim().orEmpty()
      val replacement = (map["replacement"] as? String)?.trim().orEmpty()
      if (trigger.isEmpty() || replacement.isEmpty() || trigger.length > 120 || replacement.length > 2_000) null
      else VoiceSnippet(trigger, replacement)
    }.take(MAX_SNIPPETS)
    return VoiceConfig(origin, token, mode, role, settings["autoPaste"] as? Boolean ?: true, snippets)
  }

  // ---- Retry spool: the last failed recording stays on disk (app-private cache) for a one-tap retry. ----

  fun saveLastRecording(context: Context, wavBytes: ByteArray, durationMs: Long, mode: String) {
    synchronized(lock) {
      runCatching {
        File(context.cacheDir, SPOOL_AUDIO).writeBytes(wavBytes)
        File(context.cacheDir, SPOOL_META).writeText(JSONObject()
          .put("durationMs", durationMs).put("mode", mode).put("savedAt", System.currentTimeMillis()).toString())
      }
    }
  }

  fun readLastRecording(context: Context): LastRecording? = synchronized(lock) {
    val audio = File(context.cacheDir, SPOOL_AUDIO)
    val meta = File(context.cacheDir, SPOOL_META)
    if (!audio.isFile || !meta.isFile) return null
    val recording = runCatching {
      val json = JSONObject(meta.readText())
      LastRecording(audio.readBytes(), json.getLong("durationMs"), json.optString("mode", MODE_DICTATE), json.getLong("savedAt"))
    }.getOrNull()
    if (recording == null || System.currentTimeMillis() - recording.savedAt > SPOOL_TTL_MS) {
      audio.delete()
      meta.delete()
      return null
    }
    recording
  }

  fun hasLastRecording(context: Context): Boolean = synchronized(lock) {
    File(context.cacheDir, SPOOL_AUDIO).isFile && File(context.cacheDir, SPOOL_META).isFile
  }

  fun clearLastRecording(context: Context) {
    synchronized(lock) {
      File(context.cacheDir, SPOOL_AUDIO).delete()
      File(context.cacheDir, SPOOL_META).delete()
    }
  }

  // ---- Encrypted storage (same AndroidKeyStore AES/GCM layout as EventOutbox). ----

  private fun store(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  private fun key(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    return (store.getKey(KEY_ALIAS, null) as? SecretKey) ?: KeyGenerator.getInstance("AES", "AndroidKeyStore").run {
      init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build())
      generateKey()
    }
  }

  private fun write(context: Context, config: VoiceConfig?) {
    val editor = store(context).edit()
    if (config == null) {
      editor.remove("config")
    } else {
      val data = JSONObject()
        .put("podOrigin", config.podOrigin)
        .put("token", config.token)
        .put("mode", config.mode)
        .put("agentRoleId", config.agentRoleId ?: JSONObject.NULL)
        .put("autoPaste", config.autoPaste)
        .put("snippets", JSONArray(config.snippets.map { JSONObject().put("trigger", it.trigger).put("replacement", it.replacement) }))
        .toString().toByteArray(Charsets.UTF_8)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
      val sealed = cipher.iv + cipher.doFinal(data)
      editor.putString("config", Base64.encodeToString(sealed, Base64.NO_WRAP))
    }
    check(editor.commit()) { "Could not save Helm Voice settings" }
  }

  private fun readLocked(context: Context): VoiceConfig? {
    val encoded = store(context).getString("config", null) ?: return null
    return runCatching {
      val sealed = Base64.decode(encoded, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed.copyOfRange(0, 12)))
      }
      val json = JSONObject(cipher.doFinal(sealed, 12, sealed.size - 12).toString(Charsets.UTF_8))
      val snippets = json.optJSONArray("snippets") ?: JSONArray()
      VoiceConfig(
        podOrigin = json.getString("podOrigin"),
        token = json.getString("token"),
        mode = json.optString("mode", MODE_DICTATE).takeIf { it == MODE_AGENT } ?: MODE_DICTATE,
        agentRoleId = if (json.isNull("agentRoleId")) null else json.optString("agentRoleId").takeIf { it.isNotBlank() },
        autoPaste = json.optBoolean("autoPaste", true),
        snippets = (0 until snippets.length()).map {
          val item = snippets.getJSONObject(it)
          VoiceSnippet(item.getString("trigger"), item.getString("replacement"))
        }
      )
    }.getOrNull()
  }
}
