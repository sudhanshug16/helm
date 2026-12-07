package dev.helm.androidcontrol

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

@Suppress("DEPRECATION")
class HelmAccessibilityService : AccessibilityService() {
  private val references = mutableMapOf<String, AccessibilityNodeInfo>()
  private var prefix = ""
  private var expiresAt = 0L
  private var windowId = -1
  private var windowPackage: String? = null

  override fun onServiceConnected() { if (BuildConfig.SIDELOAD) instance = this }
  override fun onAccessibilityEvent(event: AccessibilityEvent) { clear() }
  override fun onInterrupt() { clear() }

  override fun onUnbind(intent: Intent?): Boolean {
    if (instance === this) instance = null
    clear()
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    clear()
    super.onDestroy()
  }

  private fun clear() {
    references.values.forEach { it.recycle() }
    references.clear()
    expiresAt = 0L
    windowId = -1
    windowPackage = null
  }

  internal fun snapshot(): Map<String, String>? {
    clear()
    val root = rootInActiveWindow ?: return null
    try {
      val sourcePackage = root.packageName?.toString() ?: return null
      if (sourcePackage == packageName || !root.isVisibleToUser) return null
      prefix = UUID.randomUUID().toString().take(12)
      windowId = root.windowId
      windowPackage = sourcePackage
      val tree = serialize(root, 0) ?: return null
      expiresAt = SystemClock.elapsedRealtime() + 45_000L
      return mapOf("packageName" to sourcePackage, "tree" to tree.toString())
    } finally {
      root.recycle()
    }
  }

  private fun serialize(node: AccessibilityNodeInfo, depth: Int): JSONObject? {
    if (depth > 35 || references.size >= 600 || !node.isVisibleToUser ||
      node.packageName?.toString() != windowPackage) return null
    val ref = "$prefix-${references.size + 1}"
    references[ref] = AccessibilityNodeInfo.obtain(node)
    val bounds = Rect().also(node::getBoundsInScreen)
    val text = node.text?.toString().orEmpty()
    val desc = node.contentDescription?.toString().orEmpty()
    val sensitive = node.isPassword || DeviceEvents.looksSensitive("$text $desc")
    val children = JSONArray()
    if (!sensitive) {
      for (i in 0 until node.childCount) {
        if (references.size >= 600) break
        val child = node.getChild(i) ?: continue
        try { serialize(child, depth + 1)?.let { children.put(it) } } finally { child.recycle() }
      }
    }
    return JSONObject()
      .put("ref", ref)
      .put("text", if (sensitive) "" else text.take(600))
      .put("contentDesc", if (sensitive) "" else desc.take(600))
      .put("className", node.className?.toString().orEmpty())
      .put("bounds", JSONObject().put("left", bounds.left).put("top", bounds.top)
        .put("right", bounds.right).put("bottom", bounds.bottom))
      .put("clickable", node.isClickable && !sensitive)
      .put("editable", node.isEditable && !sensitive)
      .put("children", children)
  }

  internal fun perform(ref: String, action: String, text: String?): Map<String, Any> {
    val node = references[ref] ?: return DeviceEvents.failed("Take a fresh accessibility snapshot")
    val root = rootInActiveWindow ?: return DeviceEvents.failed("Android has no active app window")
    val sameWindow = try {
      root.windowId == windowId && root.packageName?.toString() == windowPackage
    } finally {
      root.recycle()
    }
    if (!sameWindow || SystemClock.elapsedRealtime() >= expiresAt || !node.refresh() || !node.isVisibleToUser) {
      clear()
      return DeviceEvents.failed("Accessibility reference expired")
    }
    if (node.isPassword || DeviceEvents.looksSensitive("${node.text?.toString().orEmpty()} ${node.contentDescription?.toString().orEmpty()}")) {
      return DeviceEvents.failed("Sensitive controls require direct interaction")
    }
    val success = when (action) {
      "click" -> node.isClickable && node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
      "setText" -> node.isEditable && text != null && text.length <= 4_000 &&
        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
          putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        })
      "scrollForward" -> node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
      "scrollBackward" -> node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
      else -> false
    }
    return if (success) DeviceEvents.ok() else DeviceEvents.failed("The active app rejected the accessibility action")
  }

  companion object {
    internal var instance: HelmAccessibilityService? = null
      private set
  }
}
