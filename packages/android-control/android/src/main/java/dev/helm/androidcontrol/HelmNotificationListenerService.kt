package dev.helm.androidcontrol

import android.app.Notification
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.Intent
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

class HelmNotificationListenerService : NotificationListenerService() {
  private val replies = mutableMapOf<String, Reply>()

  override fun onListenerConnected() {
    instance = this
    current().forEach { rememberReply(it) }
  }

  override fun onListenerDisconnected() {
    if (instance === this) instance = null
    replies.clear()
  }

  override fun onDestroy() {
    onListenerDisconnected()
    super.onDestroy()
  }

  override fun onNotificationPosted(sbn: StatusBarNotification) {
    rememberReply(sbn)
    payload(sbn)?.let { DeviceEvents.emit(this, "onNotificationReceived", it) }
  }

  override fun onNotificationRemoved(sbn: StatusBarNotification) {
    replies.remove(sbn.key)
    DeviceEvents.emit(this, "onNotificationRemoved", mapOf(
      "notificationKey" to sbn.key,
      "packageName" to sbn.packageName
    ))
  }

  internal fun list() = current().sortedByDescending { it.postTime }.take(100).mapNotNull(::payload)

  internal fun reply(key: String, text: String): Map<String, Any> {
    if (text.isBlank() || text.length > 4_000) return DeviceEvents.failed("Reply must contain 1–4000 characters")
    prune()
    val reply = replies[key] ?: return DeviceEvents.failed("Inline reply expired or is unavailable")
    if (current().none { it.key == key && it.postTime == reply.postTime }) {
      replies.remove(key)
      return DeviceEvents.failed("Notification is no longer active")
    }
    val values = Bundle().apply { putCharSequence(reply.input.resultKey, text) }
    val intent = Intent()
    RemoteInput.addResultsToIntent(arrayOf(reply.input), intent, values)
    return try {
      reply.action.actionIntent.send(this, 0, intent)
      replies.remove(key)
      DeviceEvents.ok()
    } catch (_: PendingIntent.CanceledException) {
      replies.remove(key)
      DeviceEvents.failed("The notification app canceled the reply")
    } catch (_: SecurityException) {
      replies.remove(key)
      DeviceEvents.failed("The notification app rejected the reply")
    }
  }

  private fun current(): Array<StatusBarNotification> = try {
    activeNotifications ?: emptyArray()
  } catch (_: SecurityException) {
    emptyArray()
  }

  private fun prune(now: Long = System.currentTimeMillis()) {
    replies.entries.removeAll { it.value.expiresAt <= now }
  }

  private fun rememberReply(sbn: StatusBarNotification) {
    prune()
    replies.remove(sbn.key)
    val expiresAt = sbn.postTime + REPLY_TTL_MS
    if (expiresAt <= System.currentTimeMillis() || payload(sbn) == null) return
    for (action in sbn.notification.actions.orEmpty()) {
      val input = action.remoteInputs?.firstOrNull { it.allowFreeFormInput } ?: continue
      val pending = action.actionIntent ?: continue
      if (pending.creatorPackage != sbn.packageName ||
        (android.os.Build.VERSION.SDK_INT >= 31 && pending.isImmutable)) continue
      replies[sbn.key] = Reply(action, input, sbn.postTime, expiresAt)
      return
    }
  }

  @Suppress("DEPRECATION")
  private fun payload(sbn: StatusBarNotification): Map<String, Any?>? {
    val notification = sbn.notification
    if (sbn.packageName == packageName || notification.visibility == Notification.VISIBILITY_SECRET ||
      (notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return null
    val extras = notification.extras
    val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
    val messages = if (android.os.Build.VERSION.SDK_INT >= 30) {
      Notification.MessagingStyle.Message.getMessagesFromBundleArray(
        extras.getParcelableArray(Notification.EXTRA_MESSAGES)
      )
    } else emptyList()
    val text = messages.lastOrNull()?.text?.toString()
      ?: extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
      ?: extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
    if (DeviceEvents.looksSensitive("$title $text")) return null
    val label = runCatching {
      packageManager.getApplicationInfo(sbn.packageName, 0).loadLabel(packageManager).toString()
    }.getOrDefault(sbn.packageName)
    return mapOf(
      "type" to "notification_received",
      "notificationKey" to sbn.key,
      "packageName" to sbn.packageName,
      "appName" to label,
      "title" to title.take(300),
      "text" to text.take(4_000),
      "canInlineReply" to (replies[sbn.key]?.expiresAt?.let { it > System.currentTimeMillis() } ?: false),
      "postedAt" to DeviceEvents.timestamp(sbn.postTime)
    )
  }

  private data class Reply(
    val action: Notification.Action,
    val input: RemoteInput,
    val postTime: Long,
    val expiresAt: Long
  )

  companion object {
    private const val REPLY_TTL_MS = 15 * 60 * 1_000L
    internal var instance: HelmNotificationListenerService? = null
      private set
  }
}
