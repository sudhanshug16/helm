package dev.helm.androidcontrol

import android.Manifest
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.PixelFormat
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.service.quicksettings.TileService
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.abs

/**
 * Floating "Helm Voice" bubble. A microphone-typed foreground service keeps capture allowed while the user
 * works in other apps; the overlay window is FLAG_NOT_FOCUSABLE so it never steals the target field's focus.
 */
class HelmVoiceOverlayService : Service() {
  private enum class Phase { IDLE, RECORDING, BUSY }

  private val main = Handler(Looper.getMainLooper())
  private val worker: ExecutorService = Executors.newSingleThreadExecutor()
  private val capture = HelmAudioCapture()
  private var promoted = false
  private var phase = Phase.IDLE
  private var mode = HelmVoiceConfig.MODE_DICTATE
  private var hasSpool = false
  private var menuOpen = false
  private var flashText: String? = null
  private var flashColor = HelmVoiceUi.TEXT
  private var elapsedMs = 0L

  private var windowManager: WindowManager? = null
  private var params: WindowManager.LayoutParams? = null
  private var root: LinearLayout? = null
  private lateinit var pill: LinearLayout
  private lateinit var dot: View
  private lateinit var label: TextView
  private lateinit var levels: VoiceLevelView
  private lateinit var timer: TextView
  private lateinit var retry: TextView
  private lateinit var cancel: TextView
  private lateinit var send: TextView
  private lateinit var menu: LinearLayout
  private var snappedRight = true
  private var snapAnimator: ValueAnimator? = null

  private val clearFlash = Runnable { flashText = null; render() }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }
    if (!promoted) {
      missingRequirement(this)?.let { return fail(it) }
      try {
        startForegroundCompat()
        promoted = true
      } catch (_: RuntimeException) {
        // Android 12+ blocks starting (and Android 14+ blocks mic-typed) foreground services from the background.
        return fail("Open Helm to start the voice bubble")
      }
      try {
        showBubble()
      } catch (_: RuntimeException) {
        return fail("Allow Helm to display over other apps")
      }
      isRunning = true
      requestTileRefresh()
      HelmPodVoiceClient.emitVoiceEvent("overlay_started", mapOf("source" to "overlay", "mode" to mode))
    }
    if (intent?.getBooleanExtra(EXTRA_AUTO_RECORD, false) == true && phase == Phase.IDLE) startRecording()
    return START_NOT_STICKY
  }

  private fun fail(message: String): Int {
    HelmPodVoiceClient.emitVoiceEvent("error", mapOf("source" to "overlay", "error" to message))
    stopSelf()
    return START_NOT_STICKY
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    main.post { snap(animate = false) }
  }

  override fun onDestroy() {
    val wasRunning = isRunning
    isRunning = false
    capture.cancel()
    worker.shutdownNow()
    snapAnimator?.cancel()
    main.removeCallbacksAndMessages(null)
    root?.let { view -> runCatching { windowManager?.removeView(view) } }
    root = null
    if (promoted) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    }
    if (wasRunning) HelmPodVoiceClient.emitVoiceEvent("overlay_stopped", mapOf("source" to "overlay"))
    requestTileRefresh()
    super.onDestroy()
  }

  private fun requestTileRefresh() {
    runCatching { TileService.requestListeningState(this, ComponentName(this, HelmVoiceTileService::class.java)) }
  }

  // ---------------------------------------------------------------- foreground notification

  private fun startForegroundCompat() {
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= 26) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Helm Voice", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Keeps the Helm Voice bubble available over other apps"
        setShowBadge(false)
      })
    }
    val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID) else @Suppress("DEPRECATION") Notification.Builder(this)
    builder.setSmallIcon(R.drawable.helm_voice_mic)
      .setContentTitle("Helm Voice is ready")
      .setContentText("Tap the bubble to dictate or talk to your agent")
      .setOngoing(true)
      .setShowWhen(false)
      .addAction(Notification.Action.Builder(
        Icon.createWithResource(this, R.drawable.helm_voice_mic),
        "Hide bubble",
        PendingIntent.getService(this, 1, Intent(this, HelmVoiceOverlayService::class.java).setAction(ACTION_STOP),
          PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      ).build())
    launchIntent(this)?.let {
      builder.setContentIntent(PendingIntent.getActivity(this, 2, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
    }
    if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    val notification = builder.build()
    if (Build.VERSION.SDK_INT >= 30) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  // ---------------------------------------------------------------- bubble UI

  @SuppressLint("ClickableViewAccessibility")
  private fun showBubble() {
    val ctx = this
    fun dp(v: Float) = HelmVoiceUi.dp(ctx, v)
    mode = HelmVoiceConfig.read(this)?.mode ?: HelmVoiceConfig.MODE_DICTATE
    hasSpool = HelmVoiceConfig.hasLastRecording(this)
    val wm = getSystemService(WINDOW_SERVICE) as WindowManager

    pill = LinearLayout(ctx).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(12f), 0, dp(6f), 0)
      elevation = dp(6f).toFloat()
    }
    dot = View(ctx)
    label = HelmVoiceUi.label(ctx, "🎙 Helm", 14f, bold = true).apply { setPadding(dp(8f), 0, dp(6f), 0) }
    levels = VoiceLevelView(ctx, bars = 8)
    timer = HelmVoiceUi.label(ctx, "0:00", 13f).apply { setPadding(dp(8f), 0, dp(6f), 0) }
    fun round(text: String, fill: Int, description: String, action: () -> Unit) =
      HelmVoiceUi.key(ctx, text, 15f, 16f, fill).apply {
        contentDescription = description
        setOnClickListener { action() }
      }
    retry = round("↻", HelmVoiceUi.ELEVATED, "Retry last recording") { retryLast() }
    cancel = round("✕", HelmVoiceUi.ELEVATED, "Cancel recording") { cancelRecording() }
    send = round("✓", HelmVoiceUi.SUCCESS, "Stop and send") { finishRecording() }.apply { setTextColor(HelmVoiceUi.SURFACE) }
    pill.addView(dot, LinearLayout.LayoutParams(dp(9f), dp(9f)))
    pill.addView(label, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
    pill.addView(levels, LinearLayout.LayoutParams(dp(56f), dp(20f)))
    pill.addView(timer, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
    for (button in listOf(retry, cancel, send)) {
      pill.addView(button, LinearLayout.LayoutParams(dp(32f), dp(32f)).apply { leftMargin = dp(4f) })
    }

    menu = LinearLayout(ctx).apply {
      orientation = LinearLayout.VERTICAL
      background = HelmVoiceUi.rounded(ctx, HelmVoiceUi.ELEVATED, 14f, HelmVoiceUi.BORDER)
      setPadding(dp(6f), dp(6f), dp(6f), dp(6f))
      visibility = View.GONE
      elevation = dp(6f).toFloat()
    }

    val container = LinearLayout(ctx).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(4f), dp(4f), dp(4f), dp(8f))
      addView(pill, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(44f)))
      addView(menu, LinearLayout.LayoutParams(dp(196f), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6f) })
      setOnTouchListener(BubbleTouch())
      // Taps (and TalkBack activation) route through performClick.
      setOnClickListener { onBubbleTap() }
      addOnLayoutChangeListener { _, left, _, right, _, oldLeft, _, oldRight, _ ->
        if (snappedRight && right - left != oldRight - oldLeft) snap(animate = false)
      }
    }

    @Suppress("DEPRECATION")
    val type = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY else WindowManager.LayoutParams.TYPE_PHONE
    val layout = WindowManager.LayoutParams(
      ViewGroup.LayoutParams.WRAP_CONTENT,
      ViewGroup.LayoutParams.WRAP_CONTENT,
      type,
      WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
      PixelFormat.TRANSLUCENT
    ).apply {
      gravity = Gravity.TOP or Gravity.START
      val metrics = resources.displayMetrics
      x = metrics.widthPixels - dp(150f)
      y = (metrics.heightPixels * 0.38f).toInt()
    }
    wm.addView(container, layout)
    windowManager = wm
    params = layout
    root = container
    render()
  }

  private fun render() {
    val view = root ?: return
    val ctx = view.context
    val recording = phase == Phase.RECORDING
    val accent = HelmVoiceUi.accent(mode)
    pill.background = HelmVoiceUi.rounded(ctx, HelmVoiceUi.SURFACE, 22f, if (recording) HelmVoiceUi.RECORDING else HelmVoiceUi.BORDER)
    dot.background = HelmVoiceUi.oval(if (recording) HelmVoiceUi.RECORDING else accent)
    levels.color = if (recording) HelmVoiceUi.RECORDING else accent
    if (!recording) levels.reset()
    levels.visibility = if (recording) View.VISIBLE else View.GONE
    timer.visibility = if (recording) View.VISIBLE else View.GONE
    cancel.visibility = if (recording) View.VISIBLE else View.GONE
    send.visibility = if (recording) View.VISIBLE else View.GONE
    retry.visibility = if (!recording && phase == Phase.IDLE && hasSpool && flashText == null) View.VISIBLE else View.GONE
    val flash = flashText
    label.setTextColor(if (flash != null) flashColor else HelmVoiceUi.TEXT)
    label.text = when {
      flash != null -> flash
      recording -> ""
      phase == Phase.BUSY -> if (mode == HelmVoiceConfig.MODE_AGENT) "Sending…" else "Polishing…"
      mode == HelmVoiceConfig.MODE_AGENT -> "🎙 Agent"
      else -> "🎙 Helm"
    }
    label.visibility = if (recording) View.GONE else View.VISIBLE
    val seconds = elapsedMs / 1_000
    timer.text = "${seconds / 60}:${"%02d".format(seconds % 60)}"
    pill.contentDescription = when {
      recording -> "Helm Voice recording. Tap to send"
      else -> "Helm Voice. Tap to record, long-press for options"
    }
    renderMenu()
  }

  private fun renderMenu() {
    val ctx = root?.context ?: return
    menu.visibility = if (menuOpen && phase == Phase.IDLE) View.VISIBLE else View.GONE
    if (menu.visibility != View.VISIBLE) return
    menu.removeAllViews()
    fun item(text: String, color: Int = HelmVoiceUi.TEXT, action: () -> Unit) {
      val row = HelmVoiceUi.label(ctx, text, 14f, color).apply {
        isClickable = true
        setPadding(HelmVoiceUi.dp(ctx, 10f), 0, HelmVoiceUi.dp(ctx, 10f), 0)
        background = android.graphics.drawable.StateListDrawable().apply {
          addState(intArrayOf(android.R.attr.state_pressed), HelmVoiceUi.rounded(ctx, HelmVoiceUi.PRESSED, 10f))
        }
        setOnClickListener { action() }
      }
      menu.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, HelmVoiceUi.dp(ctx, 40f)))
    }
    val agent = mode == HelmVoiceConfig.MODE_AGENT
    item(if (agent) "Mode: Talk to Agent  ⇄" else "Mode: Dictate  ⇄", HelmVoiceUi.accent(mode)) {
      changeMode(if (agent) HelmVoiceConfig.MODE_DICTATE else HelmVoiceConfig.MODE_AGENT)
    }
    if (hasSpool) item("↻ Retry last recording") { menuOpen = false; retryLast() }
    item("Open Helm") {
      menuOpen = false
      render()
      launchIntent(this)?.let { runCatching { startActivity(it) } }
    }
    item("Hide bubble", HelmVoiceUi.MUTED) { stopSelf() }
  }

  private fun flash(message: String, color: Int, durationMs: Long = 2_200L) {
    flashText = message
    flashColor = color
    main.removeCallbacks(clearFlash)
    main.postDelayed(clearFlash, durationMs)
    render()
  }

  private fun changeMode(next: String) {
    mode = next
    render()
    worker.execute { runCatching { HelmVoiceConfig.setMode(applicationContext, next) } }
    HelmPodVoiceClient.emitVoiceEvent("mode_changed", mapOf("source" to "overlay", "mode" to next))
  }

  /** Drag anywhere, snap to the nearest edge; tap records/sends; long-press (idle) opens the menu. */
  private inner class BubbleTouch : View.OnTouchListener {
    private var downX = 0f
    private var downY = 0f
    private var startX = 0
    private var startY = 0
    private var dragging = false
    private var longPressed = false
    private val slop = ViewConfiguration.get(this@HelmVoiceOverlayService).scaledTouchSlop
    private val longPress = Runnable {
      longPressed = true
      if (phase == Phase.IDLE) {
        root?.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        menuOpen = !menuOpen
        render()
      }
    }

    override fun onTouch(view: View, event: MotionEvent): Boolean {
      val layout = params ?: return false
      when (event.actionMasked) {
        MotionEvent.ACTION_OUTSIDE -> {
          if (menuOpen) {
            menuOpen = false
            render()
          }
          return false
        }
        MotionEvent.ACTION_DOWN -> {
          snapAnimator?.cancel()
          downX = event.rawX
          downY = event.rawY
          startX = layout.x
          startY = layout.y
          dragging = false
          longPressed = false
          main.postDelayed(longPress, ViewConfiguration.getLongPressTimeout().toLong())
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.rawX - downX
          val dy = event.rawY - downY
          if (!dragging && (abs(dx) > slop || abs(dy) > slop)) {
            dragging = true
            main.removeCallbacks(longPress)
          }
          if (dragging) {
            snappedRight = false
            layout.x = startX + dx.toInt()
            layout.y = startY + dy.toInt()
            clamp(layout, view)
            runCatching { windowManager?.updateViewLayout(view, layout) }
          }
        }
        MotionEvent.ACTION_UP -> {
          main.removeCallbacks(longPress)
          when {
            dragging -> snap(animate = true)
            !longPressed -> view.performClick()
          }
        }
        MotionEvent.ACTION_CANCEL -> {
          main.removeCallbacks(longPress)
          if (dragging) snap(animate = true)
        }
      }
      return true
    }
  }

  private fun clamp(layout: WindowManager.LayoutParams, view: View) {
    val metrics = resources.displayMetrics
    layout.x = layout.x.coerceIn(0, (metrics.widthPixels - view.width).coerceAtLeast(0))
    layout.y = layout.y.coerceIn(0, (metrics.heightPixels - view.height).coerceAtLeast(0))
  }

  private fun snap(animate: Boolean) {
    val view = root ?: return
    val layout = params ?: return
    val width = resources.displayMetrics.widthPixels
    val right = if (animate) layout.x + view.width / 2 > width / 2 else snappedRight
    val target = if (right) (width - view.width).coerceAtLeast(0) else 0
    snappedRight = right
    clamp(layout, view)
    snapAnimator?.cancel()
    if (!animate || layout.x == target) {
      layout.x = target
      runCatching { windowManager?.updateViewLayout(view, layout) }
      return
    }
    snapAnimator = ValueAnimator.ofInt(layout.x, target).apply {
      duration = 180
      addUpdateListener {
        layout.x = it.animatedValue as Int
        if (root != null) runCatching { windowManager?.updateViewLayout(view, layout) }
      }
      start()
    }
  }

  // ---------------------------------------------------------------- recording

  private fun onBubbleTap() {
    when {
      menuOpen -> { menuOpen = false; render() }
      phase == Phase.IDLE -> startRecording()
      phase == Phase.RECORDING -> finishRecording()
    }
  }

  private fun startRecording() {
    if (phase != Phase.IDLE) return
    menuOpen = false
    val missing = missingRequirement(this)
    if (missing != null) return flash(missing, HelmVoiceUi.RECORDING, 3_500L)
    mode = HelmVoiceConfig.read(this)?.mode ?: mode
    val started = capture.start(
      onLevel = { level, durationMs -> main.post { onLevel(level, durationMs) } },
      onLimit = { main.post { finishRecording() } }
    )
    if (!started) return flash("Microphone is busy", HelmVoiceUi.RECORDING)
    phase = Phase.RECORDING
    elapsedMs = 0L
    flashText = null
    main.removeCallbacks(clearFlash)
    root?.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
    render()
    HelmPodVoiceClient.emitVoiceEvent("recording_started", mapOf("source" to "overlay", "mode" to mode))
  }

  private fun onLevel(level: Float, durationMs: Long) {
    if (phase != Phase.RECORDING || root == null) return
    levels.push(level)
    if (durationMs / 1_000 != elapsedMs / 1_000) {
      elapsedMs = durationMs
      val seconds = durationMs / 1_000
      timer.text = "${seconds / 60}:${"%02d".format(seconds % 60)}"
    } else {
      elapsedMs = durationMs
    }
  }

  private fun cancelRecording() {
    if (phase != Phase.RECORDING) return
    capture.cancel()
    phase = Phase.IDLE
    HelmPodVoiceClient.emitVoiceEvent("recording_cancelled", mapOf("source" to "overlay", "mode" to mode))
    flash("Discarded", HelmVoiceUi.MUTED, 1_200L)
  }

  private fun finishRecording() {
    if (phase != Phase.RECORDING) return
    val cfg = HelmVoiceConfig.read(this) ?: run {
      capture.cancel()
      phase = Phase.IDLE
      return flash("Connect Helm to your pod", HelmVoiceUi.RECORDING, 3_500L)
    }
    phase = Phase.BUSY
    render()
    val currentMode = mode
    val appName = HelmPodVoiceClient.appLabel(this, HelmAccessibilityService.instance?.activePackageName())
    worker.execute {
      val audio = capture.stop()
      if (audio == null || audio.durationMs < HelmAudioCapture.MIN_DURATION_MS) {
        main.post {
          phase = Phase.IDLE
          flash("Too short", HelmVoiceUi.MUTED)
        }
        return@execute
      }
      HelmPodVoiceClient.emitVoiceEvent("recording_stopped", mapOf("source" to "overlay", "mode" to currentMode, "durationMs" to audio.durationMs))
      process(cfg, audio.wavBytes, audio.durationMs, currentMode, HelmPodVoiceClient.newMessageId(), appName)
    }
  }

  private fun retryLast() {
    if (phase != Phase.IDLE) return
    val cfg = HelmVoiceConfig.read(this) ?: return flash("Connect Helm to your pod", HelmVoiceUi.RECORDING, 3_500L)
    val currentMode = mode
    phase = Phase.BUSY
    render()
    worker.execute {
      val spooled = HelmVoiceConfig.readLastRecording(applicationContext)
      if (spooled == null) {
        main.post { hasSpool = false; phase = Phase.IDLE; flash("Nothing to retry", HelmVoiceUi.MUTED) }
        return@execute
      }
      process(cfg, spooled.wavBytes, spooled.durationMs, currentMode, spooled.messageId, null)
    }
  }

  /** Runs on the worker thread. */
  private fun process(cfg: VoiceConfig, wav: ByteArray, durationMs: Long, currentMode: String, messageId: String, appName: String?) {
    HelmPodVoiceClient.emitVoiceEvent("transcribing", mapOf("source" to "overlay", "mode" to currentMode, "durationMs" to durationMs))
    val outcome = HelmPodVoiceClient.transcribe(cfg, wav, durationMs, appName)
    if (outcome is TranscribeOutcome.Failure) return spoolAndFail(wav, durationMs, currentMode, messageId, outcome.message)
    val success = outcome as TranscribeOutcome.Success
    val text = success.text.trim()
    HelmVoiceConfig.clearLastRecording(applicationContext)
    if (text.isEmpty()) {
      main.post { hasSpool = false; phase = Phase.IDLE; flash("Didn't catch that", HelmVoiceUi.MUTED) }
      return
    }
    HelmPodVoiceClient.emitVoiceEvent("transcribed", mapOf(
      "source" to "overlay", "mode" to currentMode, "text" to text, "provider" to success.provider,
      "polished" to success.polished, "latencyMs" to success.latencyMs, "durationMs" to durationMs
    ))
    if (currentMode == HelmVoiceConfig.MODE_AGENT) {
      when (val dispatch = HelmPodVoiceClient.dispatchToAgent(cfg, text, messageId)) {
        is DispatchOutcome.Failure -> spoolAndFail(wav, durationMs, currentMode, messageId, dispatch.message)
        is DispatchOutcome.Success -> {
          HelmPodVoiceClient.emitVoiceEvent("dispatched", mapOf(
            "source" to "overlay", "mode" to currentMode, "text" to text, "threadId" to dispatch.threadId, "runId" to dispatch.runId
          ))
          main.post { hasSpool = false; phase = Phase.IDLE; flash("Sent to Helm ✓", HelmVoiceUi.SUCCESS) }
        }
      }
      return
    }
    main.post {
      hasSpool = false
      phase = Phase.IDLE
      val inserted = cfg.autoPaste &&
        HelmAccessibilityService.instance?.insertTextIntoFocusedField(text) == true
      if (inserted) {
        HelmPodVoiceClient.emitVoiceEvent("inserted", mapOf("source" to "overlay", "mode" to currentMode, "text" to text))
        flash("Inserted ✓", HelmVoiceUi.SUCCESS)
      } else {
        (getSystemService(CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Helm dictation", text))
        HelmPodVoiceClient.emitVoiceEvent("copied", mapOf("source" to "overlay", "mode" to currentMode, "text" to text))
        flash("Copied — paste ✓", HelmVoiceUi.SUCCESS)
      }
    }
  }

  private fun spoolAndFail(wav: ByteArray, durationMs: Long, currentMode: String, messageId: String, message: String) {
    HelmVoiceConfig.saveLastRecording(applicationContext, wav, durationMs, currentMode, messageId)
    HelmPodVoiceClient.emitVoiceEvent("error", mapOf("source" to "overlay", "mode" to currentMode, "error" to message, "retryable" to true))
    main.post {
      hasSpool = true
      phase = Phase.IDLE
      flash(message.take(48), HelmVoiceUi.RECORDING, 3_500L)
    }
  }

  companion object {
    private const val CHANNEL_ID = "helm-voice"
    private const val NOTIFICATION_ID = 42143
    private const val ACTION_STOP = "dev.helm.androidcontrol.voice.STOP"
    private const val EXTRA_AUTO_RECORD = "dev.helm.androidcontrol.voice.AUTO_RECORD"
    /** Extra on Helm's launch intent when a voice surface needs the app (setup / starting the bubble). */
    const val EXTRA_OPEN_REASON = "dev.helm.androidcontrol.voice.OPEN_REASON"

    @Volatile
    var isRunning: Boolean = false
      private set

    fun missingRequirement(context: Context): String? = when {
      !Settings.canDrawOverlays(context) -> "Allow Helm to display over other apps"
      context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED -> "Allow microphone access for Helm"
      !HelmVoiceConfig.isConfigured(context) -> "Connect Helm Voice to your pod"
      else -> null
    }

    /** Returns null when the start request was accepted, else a user-facing reason. */
    fun start(context: Context, autoRecord: Boolean): String? {
      missingRequirement(context)?.let { return it }
      val intent = Intent(context, HelmVoiceOverlayService::class.java).putExtra(EXTRA_AUTO_RECORD, autoRecord)
      return try {
        // Plain startService (not startForegroundService) so a blocked promotion can stopSelf without the
        // "did not call startForeground" crash; the service promotes itself in onStartCommand.
        context.startService(intent)
        null
      } catch (_: IllegalStateException) {
        "Open Helm to start the voice bubble"
      } catch (_: SecurityException) {
        "Android blocked the voice bubble"
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, HelmVoiceOverlayService::class.java))
    }

    internal fun launchIntent(context: Context, reason: String? = null): Intent? =
      context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (reason != null) putExtra(EXTRA_OPEN_REASON, reason)
      }
  }
}
