package dev.helm.androidcontrol

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.inputmethodservice.InputMethodService
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** Helm Voice Keyboard: system-wide dictation / Talk-to-Agent from any text field. */
class HelmVoiceImeService : InputMethodService() {
  private enum class Phase { IDLE, RECORDING, BUSY }

  private val main = Handler(Looper.getMainLooper())
  private val worker: ExecutorService = Executors.newSingleThreadExecutor()
  private val capture = HelmAudioCapture()
  private var config: VoiceConfig? = null
  private var mode = HelmVoiceConfig.MODE_DICTATE
  private var phase = Phase.IDLE
  private var session = 0
  private var lastCommitted: String? = null
  private var pressDownAt = 0L
  private var pressStartedRecording = false
  private var hasSpool = false
  private var flashing = false

  private lateinit var root: LinearLayout
  private lateinit var dictatePill: TextView
  private lateinit var agentPill: TextView
  private lateinit var status: TextView
  private lateinit var retry: TextView
  private lateinit var snippetScroll: HorizontalScrollView
  private lateinit var snippetRow: LinearLayout
  private lateinit var levels: VoiceLevelView
  private lateinit var mic: TextView
  private lateinit var setup: TextView
  private lateinit var cancel: TextView
  private lateinit var hint: TextView
  private var viewsReady = false

  private val clearFlash = Runnable { flashing = false; render() }
  private val repeatDelete = object : Runnable {
    override fun run() {
      deleteOne()
      main.postDelayed(this, 55)
    }
  }

  override fun onEvaluateFullscreenMode(): Boolean = false

  @SuppressLint("ClickableViewAccessibility")
  override fun onCreateInputView(): View {
    val ctx = this
    fun dp(v: Float) = HelmVoiceUi.dp(ctx, v)
    root = LinearLayout(ctx).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(HelmVoiceUi.SURFACE)
      setPadding(dp(8f), dp(8f), dp(8f), dp(6f))
    }

    // 1. Top bar: mode pill · status · retry
    val top = LinearLayout(ctx).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    val modes = LinearLayout(ctx).apply {
      orientation = LinearLayout.HORIZONTAL
      background = HelmVoiceUi.rounded(ctx, HelmVoiceUi.ELEVATED, 16f, HelmVoiceUi.BORDER)
      setPadding(dp(2f), dp(2f), dp(2f), dp(2f))
    }
    dictatePill = HelmVoiceUi.label(ctx, "Dictate", 12f, bold = true).apply {
      gravity = Gravity.CENTER
      setPadding(dp(10f), 0, dp(10f), 0)
      setOnClickListener { changeMode(HelmVoiceConfig.MODE_DICTATE) }
    }
    agentPill = HelmVoiceUi.label(ctx, "Talk to Agent", 12f, bold = true).apply {
      gravity = Gravity.CENTER
      setPadding(dp(10f), 0, dp(10f), 0)
      setOnClickListener { changeMode(HelmVoiceConfig.MODE_AGENT) }
    }
    modes.addView(dictatePill, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(28f)))
    modes.addView(agentPill, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(28f)))
    status = HelmVoiceUi.label(ctx, "", 13f, HelmVoiceUi.MUTED).apply { setPadding(dp(10f), 0, dp(6f), 0) }
    retry = HelmVoiceUi.key(ctx, "↻ Retry", 12f, 14f).apply {
      setPadding(dp(10f), 0, dp(10f), 0)
      setTextColor(HelmVoiceUi.TEXT)
      setOnClickListener { retryLast() }
    }
    top.addView(modes, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(32f)))
    top.addView(status, LinearLayout.LayoutParams(0, dp(32f), 1f))
    top.addView(retry, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(28f)))
    root.addView(top, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(34f)))

    // 2. Snippet strip
    snippetRow = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
    snippetScroll = HorizontalScrollView(ctx).apply {
      isHorizontalScrollBarEnabled = false
      addView(snippetRow)
    }
    root.addView(snippetScroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(30f)).apply {
      topMargin = dp(6f)
    })

    // 3. Voice deck: level meter + [Cancel] [Mic] [hint]
    levels = VoiceLevelView(ctx)
    root.addView(levels, LinearLayout.LayoutParams(dp(132f), dp(22f)).apply {
      gravity = Gravity.CENTER_HORIZONTAL
      topMargin = dp(6f)
    })
    val deck = LinearLayout(ctx).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    cancel = HelmVoiceUi.key(ctx, "Cancel", 13f, 16f).apply {
      setOnClickListener { cancelRecording() }
    }
    val cancelSlot = FrameLayout(ctx).apply {
      addView(cancel, FrameLayout.LayoutParams(dp(84f), dp(34f), Gravity.CENTER))
    }
    mic = HelmVoiceUi.label(ctx, "🎙", 26f).apply {
      gravity = Gravity.CENTER
      isClickable = true
      contentDescription = "Record voice"
      // Accessibility clicks (TalkBack) toggle; touches are handled below for tap + hold.
      setOnClickListener { if (phase == Phase.RECORDING) finishRecording() else if (phase == Phase.IDLE) startRecording() }
      setOnTouchListener { view, event -> onMicTouch(view, event) }
    }
    setup = HelmVoiceUi.key(ctx, "Open Helm", 14f, 22f, HelmVoiceUi.DICTATE).apply {
      setTextColor(HelmVoiceUi.SURFACE)
      typeface = android.graphics.Typeface.DEFAULT_BOLD
      setOnClickListener { openHelm() }
    }
    val center = FrameLayout(ctx).apply {
      addView(mic, FrameLayout.LayoutParams(dp(64f), dp(64f), Gravity.CENTER))
      addView(setup, FrameLayout.LayoutParams(dp(132f), dp(44f), Gravity.CENTER))
    }
    hint = HelmVoiceUi.label(ctx, "", 11f, HelmVoiceUi.MUTED).apply {
      gravity = Gravity.CENTER
      maxLines = 2
    }
    deck.addView(cancelSlot, LinearLayout.LayoutParams(0, dp(68f), 1f))
    deck.addView(center, LinearLayout.LayoutParams(dp(140f), dp(68f)))
    deck.addView(hint, LinearLayout.LayoutParams(0, dp(68f), 1f))
    root.addView(deck, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(68f)).apply { topMargin = dp(2f) })

    // 4. Bottom action bar
    val bottom = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
    fun addKey(view: TextView, weight: Float) {
      bottom.addView(view, LinearLayout.LayoutParams(0, dp(42f), weight).apply {
        leftMargin = dp(3f)
        rightMargin = dp(3f)
      })
    }
    addKey(HelmVoiceUi.key(ctx, "⌨", 18f).apply {
      contentDescription = "Switch keyboard"
      setOnClickListener { switchKeyboard() }
    }, 1f)
    addKey(HelmVoiceUi.key(ctx, "Undo", 13f).apply { setOnClickListener { undo() } }, 1.1f)
    addKey(HelmVoiceUi.key(ctx, "space", 13f).apply {
      setTextColor(HelmVoiceUi.MUTED)
      setOnClickListener { currentInputConnection?.commitText(" ", 1); lastCommitted = null }
    }, 2.6f)
    addKey(HelmVoiceUi.key(ctx, "⌫", 18f).apply {
      contentDescription = "Delete"
      setOnClickListener { deleteOne() }
      setOnTouchListener { view, event -> onDeleteTouch(view, event) }
    }, 1f)
    addKey(HelmVoiceUi.key(ctx, "↵", 18f).apply {
      contentDescription = "Enter"
      setOnClickListener { enter() }
    }, 1f)
    root.addView(bottom, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(42f)).apply { topMargin = dp(8f) })

    if (Build.VERSION.SDK_INT >= 30) {
      val base = root.paddingBottom
      root.setOnApplyWindowInsetsListener { view, insets ->
        val nav = insets.getInsets(WindowInsets.Type.navigationBars()).bottom
        view.setPadding(view.paddingLeft, view.paddingTop, view.paddingRight, base + nav)
        insets
      }
    }
    viewsReady = true
    reload()
    return root
  }

  override fun onStartInputView(info: EditorInfo?, restarting: Boolean) {
    super.onStartInputView(info, restarting)
    if (!restarting) {
      session++
      lastCommitted = null
    }
    reload()
  }

  override fun onFinishInputView(finishingInput: Boolean) {
    if (phase == Phase.RECORDING) cancelRecording(silent = true)
    main.removeCallbacks(repeatDelete)
    super.onFinishInputView(finishingInput)
  }

  override fun onDestroy() {
    capture.cancel()
    worker.shutdownNow()
    main.removeCallbacksAndMessages(null)
    viewsReady = false
    super.onDestroy()
  }

  // ---------------------------------------------------------------- state

  private fun reload() {
    config = HelmVoiceConfig.read(this)
    mode = config?.mode ?: mode
    hasSpool = HelmVoiceConfig.hasLastRecording(this)
    renderSnippets()
    render()
  }

  private fun micGranted() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

  private fun passwordField(): Boolean {
    val type = currentInputEditorInfo?.inputType ?: return false
    val klass = type and InputType.TYPE_MASK_CLASS
    val variation = type and InputType.TYPE_MASK_VARIATION
    return (klass == InputType.TYPE_CLASS_TEXT && variation in setOf(
      InputType.TYPE_TEXT_VARIATION_PASSWORD,
      InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
      InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
    )) || (klass == InputType.TYPE_CLASS_NUMBER && variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD)
  }

  /** Why voice can't run right now, and whether the Helm app can fix it. */
  private fun blocker(): Pair<String, Boolean>? = when {
    config == null -> "Connect Helm to your pod first" to true
    !micGranted() -> "Allow microphone access in Helm" to true
    passwordField() -> "Voice is off in password fields" to false
    else -> null
  }

  private fun render() {
    if (!viewsReady) return
    val accent = HelmVoiceUi.accent(mode)
    val agent = mode == HelmVoiceConfig.MODE_AGENT
    dictatePill.background = if (!agent) HelmVoiceUi.rounded(this, HelmVoiceUi.DICTATE, 14f) else null
    dictatePill.setTextColor(if (!agent) HelmVoiceUi.SURFACE else HelmVoiceUi.MUTED)
    agentPill.background = if (agent) HelmVoiceUi.rounded(this, HelmVoiceUi.AGENT, 14f) else null
    agentPill.setTextColor(if (agent) HelmVoiceUi.SURFACE else HelmVoiceUi.MUTED)

    val block = blocker()
    val recording = phase == Phase.RECORDING
    mic.visibility = if (block == null) View.VISIBLE else View.INVISIBLE
    setup.visibility = if (block?.second == true) View.VISIBLE else View.GONE
    mic.background = HelmVoiceUi.oval(if (recording) HelmVoiceUi.RECORDING else accent)
    mic.text = if (recording) "■" else if (phase == Phase.BUSY) "…" else "🎙"
    mic.setTextColor(if (recording) HelmVoiceUi.TEXT else HelmVoiceUi.SURFACE)
    mic.alpha = if (phase == Phase.BUSY) 0.55f else 1f
    mic.contentDescription = if (recording) "Stop and send" else "Record voice"
    cancel.visibility = if (recording) View.VISIBLE else View.INVISIBLE
    levels.color = if (recording) HelmVoiceUi.RECORDING else accent
    if (!recording) levels.reset()
    retry.visibility = if (hasSpool && phase == Phase.IDLE && block == null) View.VISIBLE else View.GONE
    hint.text = when {
      block != null -> ""
      recording -> "Tap ■ to send\nRelease if holding"
      phase == Phase.BUSY -> ""
      agent -> "Speak a request\nfor your agent"
      else -> "Tap to talk\nor hold & release"
    }
    if (!flashing) {
      status.setTextColor(if (block != null) HelmVoiceUi.TEXT else HelmVoiceUi.MUTED)
      status.text = when {
        block != null -> block.first
        recording -> status.text.takeIf { it.startsWith("Listening") } ?: "Listening 0:00…"
        phase == Phase.BUSY -> if (agent) "Sending to Helm…" else "Polishing…"
        else -> "Ready · Hold or tap mic"
      }
    }
  }

  private fun renderSnippets() {
    if (!viewsReady) return
    snippetRow.removeAllViews()
    val snippets = config?.snippets.orEmpty()
    snippetScroll.visibility = if (snippets.isEmpty()) View.GONE else View.VISIBLE
    for (snippet in snippets) {
      val chip = HelmVoiceUi.key(this, snippet.trigger, 12f, 14f).apply {
        setPadding(HelmVoiceUi.dp(context, 12f), 0, HelmVoiceUi.dp(context, 12f), 0)
        setOnClickListener { commitTranscript(snippet.replacement) }
      }
      snippetRow.addView(chip, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, HelmVoiceUi.dp(this, 28f)).apply {
        rightMargin = HelmVoiceUi.dp(this@HelmVoiceImeService, 6f)
      })
    }
  }

  private fun flash(message: String, color: Int, durationMs: Long = 2_400L) {
    if (!viewsReady) return
    flashing = true
    status.text = message
    status.setTextColor(color)
    main.removeCallbacks(clearFlash)
    main.postDelayed(clearFlash, durationMs)
    render()
  }

  private fun changeMode(next: String) {
    if (mode == next || phase != Phase.IDLE) return
    mode = next
    render()
    worker.execute { runCatching { HelmVoiceConfig.setMode(applicationContext, next) } }
    HelmPodVoiceClient.emitVoiceEvent("mode_changed", mapOf("source" to "ime", "mode" to next))
  }

  // ---------------------------------------------------------------- recording

  @Suppress("UNUSED_PARAMETER")
  private fun onMicTouch(view: View, event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        view.isPressed = true
        pressDownAt = SystemClock.uptimeMillis()
        pressStartedRecording = phase == Phase.IDLE && startRecording()
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        view.isPressed = false
        val held = SystemClock.uptimeMillis() - pressDownAt
        if (phase == Phase.RECORDING) {
          // Tap while recording → stop. Hold (> 350 ms) from idle then release → stop. Quick tap from idle → keep listening.
          if (!pressStartedRecording || held >= HOLD_MS) finishRecording()
        }
        pressStartedRecording = false
      }
    }
    return true
  }

  private fun startRecording(): Boolean {
    reload()
    if (blocker() != null || phase != Phase.IDLE) return false
    val started = capture.start(
      onLevel = { level, durationMs -> main.post { onLevel(level, durationMs) } },
      onLimit = { main.post { finishRecording() } }
    )
    if (!started) {
      flash("Microphone is busy", HelmVoiceUi.RECORDING)
      return false
    }
    phase = Phase.RECORDING
    flashing = false
    main.removeCallbacks(clearFlash)
    status.text = "Listening 0:00…"
    mic.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
    render()
    HelmPodVoiceClient.emitVoiceEvent("recording_started", mapOf("source" to "ime", "mode" to mode))
    return true
  }

  private fun onLevel(level: Float, durationMs: Long) {
    if (phase != Phase.RECORDING || !viewsReady) return
    levels.push(level)
    val seconds = durationMs / 1_000
    status.setTextColor(HelmVoiceUi.TEXT)
    status.text = "Listening ${seconds / 60}:${"%02d".format(seconds % 60)}…"
  }

  private fun cancelRecording(silent: Boolean = false) {
    if (phase != Phase.RECORDING) return
    capture.cancel()
    phase = Phase.IDLE
    HelmPodVoiceClient.emitVoiceEvent("recording_cancelled", mapOf("source" to "ime", "mode" to mode))
    if (silent) render() else flash("Discarded", HelmVoiceUi.MUTED, 1_200L)
  }

  private fun finishRecording() {
    if (phase != Phase.RECORDING) return
    phase = Phase.BUSY
    render()
    val cfg = config ?: run {
      capture.cancel()
      return failed("Connect Helm to your pod first")
    }
    val currentMode = mode
    val currentSession = session
    val appName = HelmPodVoiceClient.appLabel(this, currentInputEditorInfo?.packageName)
    worker.execute {
      val audio = capture.stop()
      if (audio == null || audio.durationMs < HelmAudioCapture.MIN_DURATION_MS) {
        main.post {
          phase = Phase.IDLE
          flash("Too short — hold or tap to talk", HelmVoiceUi.MUTED)
        }
        return@execute
      }
      HelmPodVoiceClient.emitVoiceEvent("recording_stopped", mapOf("source" to "ime", "mode" to currentMode, "durationMs" to audio.durationMs))
      process(cfg, audio.wavBytes, audio.durationMs, currentMode, currentSession, appName)
    }
  }

  private fun retryLast() {
    if (phase != Phase.IDLE) return
    val cfg = config ?: return
    val currentMode = mode
    val currentSession = session
    val appName = HelmPodVoiceClient.appLabel(this, currentInputEditorInfo?.packageName)
    phase = Phase.BUSY
    render()
    worker.execute {
      val spooled = HelmVoiceConfig.readLastRecording(applicationContext)
      if (spooled == null) {
        main.post {
          hasSpool = false
          phase = Phase.IDLE
          flash("Nothing to retry", HelmVoiceUi.MUTED)
        }
        return@execute
      }
      process(cfg, spooled.wavBytes, spooled.durationMs, currentMode, currentSession, appName)
    }
  }

  /** Runs on the worker thread. */
  private fun process(cfg: VoiceConfig, wav: ByteArray, durationMs: Long, currentMode: String, currentSession: Int, appName: String?) {
    HelmPodVoiceClient.emitVoiceEvent("transcribing", mapOf("source" to "ime", "mode" to currentMode, "durationMs" to durationMs))
    when (val outcome = HelmPodVoiceClient.transcribe(cfg, wav, durationMs, appName)) {
      is TranscribeOutcome.Failure -> spoolAndFail(wav, durationMs, currentMode, outcome.message)
      is TranscribeOutcome.Success -> {
        val text = outcome.text.trim()
        HelmVoiceConfig.clearLastRecording(applicationContext)
        if (text.isEmpty()) {
          main.post { hasSpool = false; phase = Phase.IDLE; flash("Didn't catch that — try again", HelmVoiceUi.MUTED) }
          return
        }
        HelmPodVoiceClient.emitVoiceEvent("transcribed", mapOf(
          "source" to "ime", "mode" to currentMode, "text" to text, "provider" to outcome.provider,
          "polished" to outcome.polished, "latencyMs" to outcome.latencyMs, "durationMs" to durationMs
        ))
        if (currentMode == HelmVoiceConfig.MODE_AGENT) {
          when (val dispatch = HelmPodVoiceClient.dispatchToAgent(cfg, text)) {
            is DispatchOutcome.Failure -> spoolAndFail(wav, durationMs, currentMode, dispatch.message)
            is DispatchOutcome.Success -> {
              HelmPodVoiceClient.emitVoiceEvent("dispatched", mapOf(
                "source" to "ime", "mode" to currentMode, "text" to text, "threadId" to dispatch.threadId, "runId" to dispatch.runId
              ))
              main.post { hasSpool = false; phase = Phase.IDLE; flash("Sent to Helm ✓", HelmVoiceUi.SUCCESS) }
            }
          }
        } else {
          main.post {
            hasSpool = false
            phase = Phase.IDLE
            if (currentSession == session && currentInputConnection != null) {
              commitTranscript(text)
              HelmPodVoiceClient.emitVoiceEvent("inserted", mapOf("source" to "ime", "mode" to currentMode, "text" to text))
              flash("Inserted ✓", HelmVoiceUi.SUCCESS)
            } else {
              copy(text)
              HelmPodVoiceClient.emitVoiceEvent("copied", mapOf("source" to "ime", "mode" to currentMode, "text" to text))
              flash("Copied — paste ✓", HelmVoiceUi.SUCCESS)
            }
          }
        }
      }
    }
  }

  private fun spoolAndFail(wav: ByteArray, durationMs: Long, currentMode: String, message: String) {
    HelmVoiceConfig.saveLastRecording(applicationContext, wav, durationMs, currentMode)
    HelmPodVoiceClient.emitVoiceEvent("error", mapOf("source" to "ime", "mode" to currentMode, "error" to message, "retryable" to true))
    main.post {
      hasSpool = true
      failed(message)
    }
  }

  private fun failed(message: String) {
    phase = Phase.IDLE
    flash(message, HelmVoiceUi.RECORDING, 4_000L)
  }

  // ---------------------------------------------------------------- editing

  /** Commits text with smart spacing and remembers it for Undo. */
  private fun commitTranscript(text: String) {
    val ic = currentInputConnection ?: return
    val before = ic.getTextBeforeCursor(1, 0)?.toString().orEmpty()
    val needsSpace = before.isNotEmpty() && !before.last().isWhitespace() &&
      text.firstOrNull()?.let { it in ".,;:!?)]}'\"" } != true
    val committed = (if (needsSpace) " " else "") + text
    ic.commitText(committed, 1)
    lastCommitted = committed
  }

  private fun undo() {
    val committed = lastCommitted
    lastCommitted = null
    val ic = currentInputConnection ?: return
    if (committed.isNullOrEmpty()) return flash("Nothing to undo", HelmVoiceUi.MUTED, 1_200L)
    val before = ic.getTextBeforeCursor(committed.length, 0)?.toString()
    if (before == committed) {
      ic.deleteSurroundingText(committed.length, 0)
      flash("Undone", HelmVoiceUi.MUTED, 1_200L)
    } else {
      flash("Nothing to undo", HelmVoiceUi.MUTED, 1_200L)
    }
  }

  private fun deleteOne() {
    lastCommitted = null
    val ic = currentInputConnection ?: return
    if (!ic.getSelectedText(0).isNullOrEmpty()) ic.commitText("", 1)
    else sendDownUpKeyEvents(KeyEvent.KEYCODE_DEL)
  }

  @Suppress("UNUSED_PARAMETER")
  private fun onDeleteTouch(view: View, event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        view.isPressed = true
        deleteOne()
        main.postDelayed(repeatDelete, 400)
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        view.isPressed = false
        main.removeCallbacks(repeatDelete)
      }
    }
    return true
  }

  private fun enter() {
    lastCommitted = null
    val ic = currentInputConnection ?: return
    val options = currentInputEditorInfo?.imeOptions ?: 0
    val action = options and EditorInfo.IME_MASK_ACTION
    if (options and EditorInfo.IME_FLAG_NO_ENTER_ACTION == 0 &&
      action != EditorInfo.IME_ACTION_NONE && action != EditorInfo.IME_ACTION_UNSPECIFIED) {
      ic.performEditorAction(action)
    } else {
      sendKeyChar('\n')
    }
  }

  private fun switchKeyboard() {
    if (phase == Phase.RECORDING) cancelRecording(silent = true)
    val switched = Build.VERSION.SDK_INT >= 28 && runCatching { switchToPreviousInputMethod() }.getOrDefault(false)
    if (!switched) (getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager).showInputMethodPicker()
  }

  private fun copy(text: String) {
    (getSystemService(CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Helm dictation", text))
  }

  private fun openHelm() {
    val intent = packageManager.getLaunchIntentForPackage(packageName) ?: return
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    intent.putExtra(HelmVoiceOverlayService.EXTRA_OPEN_REASON, "voiceSetup")
    runCatching { startActivity(intent) }
    requestHideSelf(0)
  }

  private companion object {
    const val HOLD_MS = 350L
  }
}
