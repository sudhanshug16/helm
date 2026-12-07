package dev.helm.androidcontrol

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony

class HelmSmsReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (!BuildConfig.SIDELOAD || intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
    val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent)
    val first = parts.firstOrNull() ?: return
    val from = first.displayOriginatingAddress ?: return
    val body = parts.joinToString("") { it.displayMessageBody.orEmpty() }
    if (from.isBlank() || body.isBlank() || DeviceEvents.looksSensitive(body)) return
    val pending = goAsync()
    DeviceEvents.emit(context, "onSmsReceived", HelmSmsManager.payload(from, body, first.timestampMillis)) {
      pending.finish()
    }
  }
}
