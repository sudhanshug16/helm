package dev.helm.androidcontrol

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/** Quick Settings "Helm Voice" tile (API 24+, which is Helm's minSdk): toggles the floating voice bubble. */
class HelmVoiceTileService : TileService() {
  private val main = Handler(Looper.getMainLooper())

  override fun onStartListening() {
    super.onStartListening()
    render(HelmVoiceOverlayService.isRunning)
  }

  override fun onStopListening() {
    main.removeCallbacksAndMessages(null)
    super.onStopListening()
  }

  override fun onClick() {
    super.onClick()
    if (isLocked) unlockAndRun { toggle() } else toggle()
  }

  private fun toggle() {
    if (HelmVoiceOverlayService.isRunning) {
      HelmVoiceOverlayService.stop(this)
      render(false)
      return
    }
    if (HelmVoiceOverlayService.start(this, autoRecord = false) != null) {
      openHelm()
      return
    }
    render(true)
    // Promotion to a microphone foreground service can still be refused (background-start rules); fall back to Helm.
    main.postDelayed({
      if (!HelmVoiceOverlayService.isRunning) {
        render(false)
        openHelm()
      }
    }, 900)
  }

  private fun render(active: Boolean) {
    val tile = qsTile ?: return
    tile.label = "Helm Voice"
    tile.state = if (active) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
    if (Build.VERSION.SDK_INT >= 29) tile.subtitle = if (active) "Bubble on" else "Off"
    tile.updateTile()
  }

  @SuppressLint("StartActivityAndCollapseDeprecated") // Intent overload only below API 34.
  private fun openHelm() {
    val intent = HelmVoiceOverlayService.launchIntent(this, "voiceOverlay") ?: return
    runCatching {
      if (Build.VERSION.SDK_INT >= 34) {
        startActivityAndCollapse(PendingIntent.getActivity(this, 3, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
      } else {
        @Suppress("DEPRECATION")
        startActivityAndCollapse(intent)
      }
    }
  }
}
