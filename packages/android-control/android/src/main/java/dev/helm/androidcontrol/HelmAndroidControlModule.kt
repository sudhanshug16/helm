package dev.helm.androidcontrol

import android.Manifest
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class HelmAndroidControlModule : Module() {
  private val context: Context
    get() = checkNotNull(appContext.reactContext) { "Helm Android context is unavailable" }
  private val observer: (String, Map<String, Any?>) -> Unit = { name, payload -> sendEvent(name, payload) }

  override fun definition() = ModuleDefinition {
    Name("HelmAndroidControl")
    Events("onNotificationReceived", "onNotificationRemoved", "onSmsReceived")

    OnCreate { DeviceEvents.add(observer) }
    OnDestroy { DeviceEvents.remove(observer) }

    AsyncFunction("getCapabilities") { capabilities() }.runOnQueue(Queues.MAIN)

    AsyncFunction("requestPermissions") { kind: String, promise: Promise ->
      val permissions = appContext.permissions
      if (kind == "sms" && HelmSmsManager.supported(context) && permissions != null) {
        permissions.askForPermissions({ promise.resolve(capabilities()) },
          Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.SEND_SMS)
      } else {
        val intent = when (kind) {
          "notification" -> Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS
          "accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS.takeIf { BuildConfig.SIDELOAD }
          else -> null
        }
        if (intent != null) {
          val activity = appContext.currentActivity
          if (activity == null) {
            promise.reject("ERR_ACTIVITY_UNAVAILABLE", "Open Helm before changing Android permissions", null)
            return@AsyncFunction
          }
          activity.startActivity(Intent(intent))
        }
        promise.resolve(capabilities())
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("listActiveNotifications") {
      HelmNotificationListenerService.instance?.list().orEmpty()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("replyToNotification") { notificationKey: String, replyText: String ->
      HelmNotificationListenerService.instance?.reply(notificationKey, replyText)
        ?: DeviceEvents.failed("Notification Listener is disconnected")
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("listRecentSms") { limit: Int -> HelmSmsManager.recent(context, limit) }

    AsyncFunction("sendSms") { address: String, body: String, subscriptionId: Int?, promise: Promise ->
      HelmSmsManager.send(context.applicationContext, address, body, subscriptionId, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("launchIntent") { action: String, uri: String?, packageName: String?, extras: Map<String, Any> ->
      launch(action, uri, packageName, extras)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("getAccessibilityTree") {
      if (BuildConfig.SIDELOAD) HelmAccessibilityService.instance?.snapshot() else null
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("performAccessibilityAction") { ref: String, action: String, text: String? ->
      if (BuildConfig.SIDELOAD) HelmAccessibilityService.instance?.perform(ref, action, text)
        ?: DeviceEvents.failed("Accessibility Service is disabled")
      else DeviceEvents.failed("Accessibility requires Helm's sideload build")
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("configureEventForwarding") { settings: Map<String, Any>? ->
      EventOutbox.configure(context.applicationContext, settings)
    }
  }

  private fun capabilities(): Map<String, Any> {
    val notificationManager = context.getSystemService(NotificationManager::class.java)
    val component = ComponentName(context, HelmNotificationListenerService::class.java)
    val notificationAllowed = if (android.os.Build.VERSION.SDK_INT >= 27) {
      notificationManager.isNotificationListenerAccessGranted(component)
    } else {
      Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
        ?.split(':')?.any { ComponentName.unflattenFromString(it) == component } ?: false
    }
    return mapOf(
      "isSupported" to true,
      "flavor" to if (BuildConfig.SIDELOAD) "sideload" else "play",
      "notificationListener" to notificationAllowed,
      "smsAvailable" to HelmSmsManager.supported(context),
      "smsReceive" to HelmSmsManager.allowed(context, Manifest.permission.RECEIVE_SMS),
      "smsRead" to HelmSmsManager.allowed(context, Manifest.permission.READ_SMS),
      "smsSend" to HelmSmsManager.allowed(context, Manifest.permission.SEND_SMS),
      "accessibilityAvailable" to BuildConfig.SIDELOAD,
      "accessibilityService" to (BuildConfig.SIDELOAD && HelmAccessibilityService.instance != null)
    )
  }

  private fun launch(action: String, uri: String?, packageName: String?, extras: Map<String, Any>): Map<String, Any> {
    val activity = appContext.currentActivity ?: return DeviceEvents.failed("Open Helm before launching an app")
    if (action.isBlank()) return DeviceEvents.failed("Android intent action is required")
    return try {
      val data = uri?.let(Uri::parse)
      if (data?.scheme in setOf("file", "content", "intent")) return DeviceEvents.failed("This URI scheme is unavailable")
      val intent = Intent(action, data).apply {
        if (packageName != null) setPackage(packageName)
        for ((key, value) in extras) {
          when (value) {
            is String -> putExtra(key, value)
            is Boolean -> putExtra(key, value)
            is Int -> putExtra(key, value)
            is Number -> putExtra(key, value.toDouble())
          }
        }
      }
      activity.startActivity(intent)
      DeviceEvents.ok()
    } catch (_: RuntimeException) {
      DeviceEvents.failed("No authorized Android activity accepted the intent")
    }
  }
}
