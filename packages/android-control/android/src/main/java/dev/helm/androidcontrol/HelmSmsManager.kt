package dev.helm.androidcontrol

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Telephony
import android.telephony.SmsManager
import android.telephony.SubscriptionManager
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import java.util.UUID

internal object HelmSmsManager {
  fun payload(from: String, body: String, time: Long): Map<String, Any?> = mapOf(
    "type" to "sms_received", "from" to from, "body" to body.take(4_000),
    "receivedAt" to DeviceEvents.timestamp(time)
  )

  fun supported(context: Context): Boolean = BuildConfig.SIDELOAD &&
    context.packageManager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY) &&
    context.getSystemService(SmsManager::class.java) != null

  fun allowed(context: Context, permission: String): Boolean = supported(context) &&
    ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

  fun recent(context: Context, limit: Int): List<Map<String, Any?>> {
    if (!allowed(context, Manifest.permission.READ_SMS)) return emptyList()
    val address = Telephony.Sms.ADDRESS
    val body = Telephony.Sms.BODY
    val date = Telephony.Sms.DATE
    return runCatching {
      context.contentResolver.query(
        Telephony.Sms.Inbox.CONTENT_URI, arrayOf(address, body, date),
        null, null, "$date DESC"
      )?.use { cursor ->
        buildList {
          while (size < limit.coerceIn(1, 100) && cursor.moveToNext()) {
            val from = cursor.getString(0).orEmpty()
            val message = cursor.getString(1).orEmpty()
            if (from.isNotBlank() && !DeviceEvents.looksSensitive(message)) add(payload(from, message, cursor.getLong(2)))
          }
        }
      }.orEmpty()
    }.getOrDefault(emptyList())
  }

  @Suppress("DEPRECATION")
  fun send(context: Context, address: String, body: String, subscriptionId: Int?, promise: Promise) {
    if (!allowed(context, Manifest.permission.SEND_SMS)) {
      promise.resolve(DeviceEvents.failed("Send SMS permission is unavailable"))
      return
    }
    if (!address.matches(Regex("\\+?[0-9 .()-]{3,25}")) || address.count(Char::isDigit) < 3 ||
        body.isBlank() || body.length > 4_000) {
      promise.resolve(DeviceEvents.failed("A valid phone number and a message of up to 4000 characters are required"))
      return
    }
    val id = subscriptionId ?: SubscriptionManager.getDefaultSmsSubscriptionId()
    if (!SubscriptionManager.isValidSubscriptionId(id)) {
      promise.resolve(DeviceEvents.failed("Choose a default SMS SIM in Android settings"))
      return
    }
    val manager = try {
      if (Build.VERSION.SDK_INT >= 31) context.getSystemService(SmsManager::class.java).createForSubscriptionId(id)
      else SmsManager.getSmsManagerForSubscriptionId(id)
    } catch (_: RuntimeException) {
      promise.resolve(DeviceEvents.failed("No SMS service for the selected SIM"))
      return
    }

    val parts = manager.divideMessage(body)
    val action = "${context.packageName}.HELM_SMS_SENT.${UUID.randomUUID()}"
    val handler = Handler(Looper.getMainLooper())
    lateinit var receiver: BroadcastReceiver
    var registered = false
    var completed = false
    var remaining = parts.size
    var error: String? = null
    lateinit var timeout: Runnable
    var sent = arrayListOf<PendingIntent>()
    fun finish(failure: String?) {
      if (completed) return
      completed = true
      handler.removeCallbacks(timeout)
      if (registered) context.unregisterReceiver(receiver)
      sent.forEach { it.cancel() }
      promise.resolve(failure?.let(DeviceEvents::failed) ?: DeviceEvents.ok())
    }
    timeout = Runnable { finish("Android did not confirm SMS submission") }
    receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != action) return
        if (resultCode != Activity.RESULT_OK && error == null) error = when (resultCode) {
          SmsManager.RESULT_ERROR_RADIO_OFF -> "Cellular radio is off"
          SmsManager.RESULT_ERROR_NO_SERVICE -> "No cellular service for the selected SIM"
          SmsManager.RESULT_ERROR_LIMIT_EXCEEDED -> "Android SMS rate limit reached"
          else -> "Android rejected SMS submission (code $resultCode)"
        }
        if (--remaining == 0) finish(error)
      }
    }
    try {
      ContextCompat.registerReceiver(context, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
      registered = true
      sent = ArrayList(parts.mapIndexed { index, _ ->
        PendingIntent.getBroadcast(context, index, Intent(action).setPackage(context.packageName),
          PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE)
      })
      handler.postDelayed(timeout, 45_000)
      if (parts.size == 1) manager.sendTextMessage(address, null, body, sent.first(), null)
      else manager.sendMultipartTextMessage(address, null, parts, sent, null)
    } catch (_: RuntimeException) {
      finish("Could not submit SMS on the selected SIM")
    }
  }
}
