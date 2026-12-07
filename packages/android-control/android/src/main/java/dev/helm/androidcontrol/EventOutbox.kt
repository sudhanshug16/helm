package dev.helm.androidcontrol

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.security.KeyStore
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.Future
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal object EventOutbox {
  private const val KEY_ALIAS = "helm-event-outbox"
  private const val JOB_ID = 42142
  private const val MAX_EVENTS = 50
  private const val EVENT_TTL_MS = 24 * 60 * 60 * 1_000L
  private val lock = Any()

  private data class Destination(
    val endpoint: String,
    val token: String,
    val notifications: Boolean,
    val sms: Boolean,
    val packages: Set<String>
  ) {
    fun admits(event: JSONObject): Boolean = when (event.optString("type")) {
      "notification_received" -> notifications && event.optString("packageName") in packages
      "sms_received" -> sms
      else -> false
    }

    fun json() = JSONObject().put("endpoint", endpoint).put("token", token)
      .put("notifications", notifications).put("sms", sms).put("packages", JSONArray(packages))
  }

  private data class Event(val id: String, val addedAt: Long, val event: JSONObject) {
    fun json() = JSONObject().put("id", id).put("addedAt", addedAt).put("event", event)
  }

  private data class Queue(val destination: Destination, val events: List<Event>)

  fun configure(context: Context, settings: Map<String, Any>?) {
    val destination = settings?.let {
      val endpoint = it["endpoint"] as? String ?: error("Pod ingress URL is required")
      val token = it["token"] as? String ?: error("Pod token is required")
      require(endpointAllowed(endpoint)) { "Use HTTPS or a private IP for Android event ingress" }
      require(token.isNotBlank() && token.none { char -> char.isWhitespace() }) { "Pod token is invalid" }
      Destination(endpoint, token, it["notifications"] == true, BuildConfig.SIDELOAD && it["sms"] == true,
        (it["allowedPackages"] as? List<*>)?.filterIsInstance<String>()?.toSet().orEmpty())
    }
    synchronized(lock) {
      if (destination == null || (!destination.notifications && !destination.sms)) {
        write(context, null)
        scheduler(context).cancel(JOB_ID)
      } else {
        val existing = read(context)
        val retained = existing?.takeIf { it.destination.endpoint == destination.endpoint && it.destination.token == destination.token }
          ?.events?.filter { destination.admits(it.event) }.orEmpty()
        write(context, Queue(destination, retained))
        if (retained.isNotEmpty()) schedule(context)
      }
    }
  }

  fun enqueue(context: Context, data: Map<String, Any?>) {
    synchronized(lock) {
      val queue = read(context) ?: return
      val event = JSONObject(data)
      if (!queue.destination.admits(event)) return
      val now = System.currentTimeMillis()
      val dedupeInput = when (event.optString("type")) {
        "sms_received" -> "sms|${event.optString("from")}|${event.optString("receivedAt")}|${event.optString("body")}"
        else -> "notification|${event.optString("notificationKey")}|${event.optString("postedAt")}"
      }
      val id = MessageDigest.getInstance("SHA-256").digest(dedupeInput.toByteArray()).joinToString("") { "%02x".format(it) }
      val recent = queue.events.filter { now - it.addedAt < EVENT_TTL_MS }
      if (recent.none { it.id == id }) {
        write(context, queue.copy(events = (recent + Event(id, now, event)).takeLast(MAX_EVENTS)))
      }
      schedule(context)
    }
  }

  fun deliver(context: Context): Boolean {
    while (!Thread.currentThread().isInterrupted) {
      val queue = synchronized(lock) {
        val stored = read(context)
        val recent = stored?.events?.filter { System.currentTimeMillis() - it.addedAt < EVENT_TTL_MS }.orEmpty()
        if (stored != null && recent.size != stored.events.size) write(context, stored.copy(events = recent))
        stored?.copy(events = recent)
      } ?: return false
      val event = queue.events.firstOrNull() ?: return false
      val response = runCatching { post(queue.destination, event) }.getOrElse { return true }
      if (response in setOf(401, 403, 404, 405, 408, 425, 429) || response in 300..399 || response >= 500) return true
      synchronized(lock) {
        val current = read(context)
        if (current != null && current.destination.endpoint == queue.destination.endpoint &&
          current.destination.token == queue.destination.token) {
          write(context, current.copy(events = current.events.filterNot { it.id == event.id }))
        }
      }
    }
    return true
  }

  fun scheduleIfWaiting(context: Context) {
    synchronized(lock) {
      if (read(context)?.events?.isNotEmpty() == true) schedule(context)
    }
  }

  private fun endpointAllowed(value: String): Boolean {
    val url = runCatching { URI(value) }.getOrNull() ?: return false
    val host = url.host?.lowercase() ?: return false
    if (url.rawUserInfo != null || url.rawQuery != null || url.rawFragment != null ||
      url.rawPath != "/api/events/android") return false
    if (url.scheme == "https") return true
    if (url.scheme != "http") return false
    if (host == "localhost" || host == "[::1]") return true
    val parts = host.split('.').map { it.toIntOrNull()?.takeIf { n -> n in 0..255 } ?: return false }
    if (parts.size != 4) return false
    val (first, second) = parts
    return first == 10 || first == 127 || (first == 192 && second == 168) ||
      (first == 172 && second in 16..31) || (first == 100 && second in 64..127)
  }

  private fun post(destination: Destination, event: Event): Int {
    val connection = URI(destination.endpoint).toURL().openConnection() as HttpURLConnection
    try {
      connection.requestMethod = "POST"
      connection.connectTimeout = 10_000
      connection.readTimeout = 10_000
      connection.instanceFollowRedirects = false
      connection.doOutput = true
      connection.setRequestProperty("Authorization", "Bearer ${destination.token}")
      connection.setRequestProperty("Content-Type", "application/json")
      connection.setRequestProperty("X-Helm-Scope", "owner")
      connection.setRequestProperty("Idempotency-Key", event.id)
      val body = event.event.toString().toByteArray(Charsets.UTF_8)
      connection.setFixedLengthStreamingMode(body.size)
      connection.outputStream.use { it.write(body) }
      return connection.responseCode
    } finally {
      connection.disconnect()
    }
  }

  private fun scheduler(context: Context) = context.getSystemService(JobScheduler::class.java)

  private fun schedule(context: Context) {
    val scheduler = scheduler(context)
    if (scheduler.getPendingJob(JOB_ID) != null) return
    val job = JobInfo.Builder(JOB_ID, ComponentName(context, HelmForwardingJob::class.java))
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setBackoffCriteria(30_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
      .build()
    scheduler.schedule(job)
  }

  private fun store(context: Context) = context.getSharedPreferences("helm-event-outbox", Context.MODE_PRIVATE)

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

  private fun write(context: Context, queue: Queue?) {
    val editor = store(context).edit()
    if (queue == null) {
      editor.remove("queue")
    } else {
      val data = JSONObject().put("destination", queue.destination.json())
        .put("events", JSONArray(queue.events.map(Event::json))).toString().toByteArray(Charsets.UTF_8)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
      val sealed = cipher.iv + cipher.doFinal(data)
      editor.putString("queue", Base64.encodeToString(sealed, Base64.NO_WRAP))
    }
    check(editor.commit()) { "Could not save Android event queue" }
  }

  private fun read(context: Context): Queue? {
    val encoded = store(context).getString("queue", null) ?: return null
    return runCatching {
      val sealed = Base64.decode(encoded, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed.copyOfRange(0, 12)))
      }
      val data = JSONObject(cipher.doFinal(sealed, 12, sealed.size - 12).toString(Charsets.UTF_8))
      val destination = data.getJSONObject("destination")
      val packages = destination.getJSONArray("packages")
      val events = data.getJSONArray("events")
      Queue(
        Destination(destination.getString("endpoint"), destination.getString("token"),
          destination.getBoolean("notifications"), destination.getBoolean("sms"),
          (0 until packages.length()).map(packages::getString).toSet()),
        (0 until events.length()).map { index ->
          val item = events.getJSONObject(index)
          Event(item.getString("id"), item.getLong("addedAt"), item.getJSONObject("event"))
        }
      )
    }.getOrNull()
  }
}

class HelmForwardingJob : JobService() {
  private val worker = Executors.newSingleThreadExecutor()
  private var work: Future<*>? = null
  @Volatile private var active: JobParameters? = null

  override fun onStartJob(params: JobParameters): Boolean {
    active = params
    work = worker.submit {
      val retry = runCatching { EventOutbox.deliver(applicationContext) }.getOrDefault(true)
      mainExecutorCompat {
        if (active !== params) return@mainExecutorCompat
        active = null
        jobFinished(params, retry)
        if (!retry) EventOutbox.scheduleIfWaiting(applicationContext)
      }
    }
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    active = null
    work?.cancel(true)
    return true
  }

  override fun onDestroy() {
    active = null
    worker.shutdownNow()
    super.onDestroy()
  }

  private fun mainExecutorCompat(action: () -> Unit) {
    android.os.Handler(mainLooper).post { action() }
  }
}
