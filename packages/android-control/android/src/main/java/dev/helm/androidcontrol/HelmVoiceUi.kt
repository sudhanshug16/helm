package dev.helm.androidcontrol

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.TextView
import kotlin.math.max
import kotlin.math.min

/** Plain-SDK styling shared by the Helm Voice keyboard and bubble (no AppCompat/Material in the IME process). */
internal object HelmVoiceUi {
  const val SURFACE = 0xFF0C0E13.toInt()
  const val ELEVATED = 0xFF171A23.toInt()
  const val PRESSED = 0xFF232837.toInt()
  const val BORDER = 0xFF262B38.toInt()
  const val DICTATE = 0xFF60A5FA.toInt()
  const val AGENT = 0xFFA78BFA.toInt()
  const val RECORDING = 0xFFEF4444.toInt()
  const val SUCCESS = 0xFF34D399.toInt()
  const val TEXT = 0xFFE5E7EB.toInt()
  const val MUTED = 0xFF9CA3AF.toInt()

  fun accent(mode: String) = if (mode == HelmVoiceConfig.MODE_AGENT) AGENT else DICTATE

  fun dp(context: Context, value: Float): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics).toInt()

  fun rounded(context: Context, color: Int, radiusDp: Float, stroke: Int? = null): GradientDrawable =
    GradientDrawable().apply {
      setColor(color)
      cornerRadius = dp(context, radiusDp).toFloat()
      if (stroke != null) setStroke(dp(context, 1f), stroke)
    }

  fun oval(color: Int): GradientDrawable = GradientDrawable().apply {
    shape = GradientDrawable.OVAL
    setColor(color)
  }

  fun label(context: Context, text: String, sizeSp: Float = 14f, color: Int = TEXT, bold: Boolean = false): TextView =
    TextView(context).apply {
      this.text = text
      setTextColor(color)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
      if (bold) typeface = Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER_VERTICAL
      maxLines = 1
      ellipsize = android.text.TextUtils.TruncateAt.END
      includeFontPadding = false
    }

  /** Rounded tappable chip / key; background reflects pressed state. */
  fun key(context: Context, text: String, sizeSp: Float = 15f, radiusDp: Float = 10f, fill: Int = ELEVATED): TextView =
    label(context, text, sizeSp).apply {
      gravity = Gravity.CENTER
      isClickable = true
      isFocusable = false
      val normal = rounded(context, fill, radiusDp, BORDER)
      val pressed = rounded(context, PRESSED, radiusDp, BORDER)
      background = android.graphics.drawable.StateListDrawable().apply {
        addState(intArrayOf(android.R.attr.state_pressed), pressed)
        addState(intArrayOf(), normal)
      }
    }
}

/** Lightweight 12-bar live level meter; feed it normalized 0..1 levels at ~15 fps. */
internal class VoiceLevelView(context: Context, private val bars: Int = 12) : View(context) {
  private val history = FloatArray(bars)
  private var cursor = 0
  private var smoothed = 0f
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = HelmVoiceUi.DICTATE }
  private val rect = RectF()

  var color: Int
    get() = paint.color
    set(value) { paint.color = value; invalidate() }

  fun push(level: Float) {
    val clamped = level.coerceIn(0f, 1f)
    smoothed = if (clamped > smoothed) clamped * 0.7f + smoothed * 0.3f else clamped * 0.35f + smoothed * 0.65f
    history[cursor] = smoothed
    cursor = (cursor + 1) % bars
    invalidate()
  }

  fun reset() {
    history.fill(0f)
    smoothed = 0f
    cursor = 0
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (width == 0 || height == 0) return
    val gap = max(2f, width / (bars * 4f))
    val barWidth = (width - gap * (bars - 1)) / bars
    val minHeight = min(height.toFloat(), barWidth)
    for (i in 0 until bars) {
      val value = history[(cursor + i) % bars]
      val barHeight = max(minHeight, value * height)
      val left = i * (barWidth + gap)
      val top = (height - barHeight) / 2f
      rect.set(left, top, left + barWidth, top + barHeight)
      paint.alpha = (110 + 145 * value).toInt().coerceIn(0, 255)
      canvas.drawRoundRect(rect, barWidth / 2f, barWidth / 2f, paint)
    }
    paint.alpha = 255
  }

  init {
    setBackgroundColor(Color.TRANSPARENT)
  }
}
