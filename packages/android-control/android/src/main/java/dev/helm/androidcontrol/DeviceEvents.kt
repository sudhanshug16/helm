package dev.helm.androidcontrol

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors

internal object DeviceEvents {
  private val observers = CopyOnWriteArraySet<(String, Map<String, Any?>) -> Unit>()
  private val main = Handler(Looper.getMainLooper())
  private val forwarding = Executors.newSingleThreadExecutor()

  fun add(observer: (String, Map<String, Any?>) -> Unit) { observers.add(observer) }
  fun remove(observer: (String, Map<String, Any?>) -> Unit) { observers.remove(observer) }

  fun emit(context: Context, name: String, data: Map<String, Any?>, afterEnqueue: (() -> Unit)? = null) {
    main.post { observers.forEach { it(name, data) } }
    if (name == "onNotificationRemoved") return
    forwarding.execute {
      try {
        runCatching { EventOutbox.enqueue(context.applicationContext, data) }
      } finally {
        afterEnqueue?.invoke()
      }
    }
  }

  /** JS-only events (voice status, live levels). These never enter the pod forwarding outbox. */
  fun emitLocal(name: String, data: Map<String, Any?>) {
    main.post { observers.forEach { it(name, data) } }
  }

  fun timestamp(milliseconds: Long): String =
    SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
      timeZone = TimeZone.getTimeZone("UTC")
    }.format(Date(milliseconds))
  fun failed(message: String): Map<String, Any> = mapOf("ok" to false, "error" to message)
  fun ok(): Map<String, Any> = mapOf("ok" to true)

  // Keep common verification-code and credential messages out of the pod event stream.
  private val sensitive = Regex(
    "\\b(otp|one[- ]time|verification code|security code|authentication code|passcode|sign[- ]?in code|login code|log[- ]?in code|cvv|password reset)\\b",
    RegexOption.IGNORE_CASE
  )
  fun looksSensitive(text: String): Boolean = sensitive.containsMatchIn(text)
}
