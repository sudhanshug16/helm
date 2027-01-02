package dev.helm.androidcontrol

import android.Manifest
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.provider.Settings
import android.util.Base64
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class HelmAndroidControlModule : Module() {
  private val context: Context
    get() = checkNotNull(appContext.reactContext) { "Helm Android context is unavailable" }
  private val observer: (String, Map<String, Any?>) -> Unit = { name, payload -> sendEvent(name, payload) }
  private val nativeCapture = HelmAudioCapture()

  override fun definition() = ModuleDefinition {
    Name("HelmAndroidControl")
    Events("onNotificationReceived", "onNotificationRemoved", "onSmsReceived", "onVoiceEvent", "onVoiceLevel")

    OnCreate { DeviceEvents.add(observer) }
    OnDestroy {
      DeviceEvents.remove(observer)
      nativeCapture.cancel()
    }

    AsyncFunction("getCapabilities") { capabilities() }.runOnQueue(Queues.MAIN)

    AsyncFunction("requestPermissions") { kind: String, promise: Promise ->
      val permissions = appContext.permissions
      if (kind == "sms" && HelmSmsManager.supported(context) && permissions != null) {
        permissions.askForPermissions({ promise.resolve(capabilities()) },
          Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS, Manifest.permission.SEND_SMS)
      } else if (kind == "microphone" && permissions != null) {
        // POST_NOTIFICATIONS lets the voice bubble's foreground-service notification show on Android 13+.
        val requested = listOfNotNull(
          Manifest.permission.RECORD_AUDIO,
          Manifest.permission.POST_NOTIFICATIONS.takeIf { Build.VERSION.SDK_INT >= 33 }
        ).filter { !granted(it) }
        if (requested.isEmpty()) promise.resolve(capabilities())
        else permissions.askForPermissions({ promise.resolve(capabilities()) }, *requested.toTypedArray())
      } else {
        val intent = when (kind) {
          "notification" -> Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
          "accessibility" -> Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
          "overlay" -> Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}"))
          "ime" -> Intent(Settings.ACTION_INPUT_METHOD_SETTINGS)
          else -> null
        }
        if (intent != null) {
          val activity = appContext.currentActivity
          if (activity == null) {
            promise.reject("ERR_ACTIVITY_UNAVAILABLE", "Open Helm before changing Android permissions", null)
            return@AsyncFunction
          }
          activity.startActivity(intent)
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

    AsyncFunction("sendSms") { address: String, body: String, promise: Promise ->
      HelmSmsManager.send(context.applicationContext, address, body, promise)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("launchIntent") { action: String, uri: String?, packageName: String?, extras: Map<String, Any> ->
      launch(action, uri, packageName, extras)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("getAccessibilityTree") {
      HelmAccessibilityService.instance?.snapshot()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("performAccessibilityAction") { ref: String ->
      HelmAccessibilityService.instance?.perform(ref)
        ?: DeviceEvents.failed("Accessibility Service is disabled")
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("configureEventForwarding") { settings: Map<String, Any>? ->
      EventOutbox.configure(context.applicationContext, settings)
    }

    // ---- Helm Voice (system-wide dictation / Talk to Agent) ----

    AsyncFunction("openImePicker") {
      context.getSystemService(InputMethodManager::class.java).showInputMethodPicker()
      DeviceEvents.ok()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("configureVoice") { settings: Map<String, Any?>? ->
      HelmVoiceConfig.configure(context.applicationContext, settings)
      if (settings == null && HelmVoiceOverlayService.isRunning) HelmVoiceOverlayService.stop(context.applicationContext)
    }

    AsyncFunction("startVoiceOverlay") { autoRecord: Boolean ->
      if (appContext.currentActivity == null) DeviceEvents.failed("Open Helm before starting the voice bubble")
      else HelmVoiceOverlayService.start(context.applicationContext, autoRecord)?.let(DeviceEvents::failed) ?: DeviceEvents.ok()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("stopVoiceOverlay") {
      HelmVoiceOverlayService.stop(context.applicationContext)
      DeviceEvents.ok()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("startNativeRecording") { startNativeRecording() }

    AsyncFunction("stopNativeRecording") { stopNativeRecording() }

    AsyncFunction("cancelNativeRecording") {
      nativeCapture.cancel()
      DeviceEvents.ok()
    }

    AsyncFunction("consumeOpenReason") {
      val intent = appContext.currentActivity?.intent
      val reason = intent?.getStringExtra(HelmVoiceOverlayService.EXTRA_OPEN_REASON)
      if (reason != null) intent.removeExtra(HelmVoiceOverlayService.EXTRA_OPEN_REASON)
      reason
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("copyToClipboard") { text: String, sensitive: Boolean? ->
      val cm = context.getSystemService(ClipboardManager::class.java)
      val clip = ClipData.newPlainText("Helm", text)
      if (sensitive == true) {
        val extras = PersistableBundle().apply {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
          } else {
            putBoolean("android.content.extra.IS_SENSITIVE", true)
          }
        }
        clip.description.extras = extras
      }
      cm.setPrimaryClip(clip)
      DeviceEvents.ok()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("setScreenSecure") { secure: Boolean ->
      val window = appContext.currentActivity?.window
      if (window != null) {
        if (secure) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
      DeviceEvents.ok()
    }.runOnQueue(Queues.MAIN)

    OnNewIntent { intent ->
      val reason = intent.getStringExtra(HelmVoiceOverlayService.EXTRA_OPEN_REASON)
      if (reason != null) {
        appContext.currentActivity?.intent?.putExtra(HelmVoiceOverlayService.EXTRA_OPEN_REASON, reason)
      }
    }
  }

  private fun granted(permission: String) =
    context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

  private fun startNativeRecording(): Map<String, Any> {
    if (!granted(Manifest.permission.RECORD_AUDIO)) return DeviceEvents.failed("Allow microphone access for Helm")
    if (nativeCapture.isRecording) return DeviceEvents.failed("Helm is already recording")
    val started = nativeCapture.start(
      onLevel = { level, durationMs ->
        DeviceEvents.emitLocal("onVoiceLevel", mapOf("level" to level.toDouble(), "durationMs" to durationMs.toDouble()))
      },
      onLimit = {
        HelmPodVoiceClient.emitVoiceEvent("recording_limit", mapOf("source" to "app", "durationMs" to HelmAudioCapture.MAX_DURATION_MS))
      }
    )
    return if (started) DeviceEvents.ok() else DeviceEvents.failed("The microphone is unavailable")
  }

  private fun stopNativeRecording(): Map<String, Any> {
    val audio = nativeCapture.stop() ?: return DeviceEvents.failed("Helm is not recording")
    return mapOf(
      "ok" to true,
      "audioBase64" to Base64.encodeToString(audio.wavBytes, Base64.NO_WRAP),
      "durationMs" to audio.durationMs.toDouble(),
      "mimeType" to "audio/wav"
    )
  }

  private fun voiceImeComponent() = ComponentName(context, HelmVoiceImeService::class.java)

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
      "notificationListener" to notificationAllowed,
      "smsAvailable" to HelmSmsManager.supported(context),
      "smsReceive" to HelmSmsManager.allowed(context, Manifest.permission.RECEIVE_SMS),
      "smsRead" to HelmSmsManager.allowed(context, Manifest.permission.READ_SMS),
      "smsSend" to HelmSmsManager.allowed(context, Manifest.permission.SEND_SMS),
      "accessibilityService" to (HelmAccessibilityService.instance != null),
      "microphone" to granted(Manifest.permission.RECORD_AUDIO),
      "overlayPermission" to Settings.canDrawOverlays(context),
      "voiceImeEnabled" to runCatching {
        context.getSystemService(InputMethodManager::class.java).enabledInputMethodList.any { it.component == voiceImeComponent() }
      }.getOrDefault(false),
      "voiceImeSelected" to (Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        ?.let(ComponentName::unflattenFromString) == voiceImeComponent()),
      "voiceOverlayRunning" to HelmVoiceOverlayService.isRunning,
      "voiceConfigured" to HelmVoiceConfig.isConfigured(context)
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
