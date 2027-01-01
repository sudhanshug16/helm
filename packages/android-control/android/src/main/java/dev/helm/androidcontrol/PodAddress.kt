package dev.helm.androidcontrol

import java.net.URI

/**
 * Where a pod token may be sent, as in the app's `pod-address.ts`: HTTPS, or HTTP to a private IP, at the root of the
 * host or at the Hub's `/pods/me` (a Cloud Pod).
 */
internal object PodAddress {
  private const val CLOUD_POD_PATH = "/pods/me"

  /** The address without trailing slashes, or null when it is not one of a pod. */
  fun normalize(value: String): String? {
    val url = runCatching { URI(value.trim()) }.getOrNull() ?: return null
    val host = url.host?.lowercase() ?: return null
    if (url.rawUserInfo != null || url.rawQuery != null || url.rawFragment != null) return null
    val path = url.rawPath.orEmpty().trimEnd('/')
    if (path.isNotEmpty() && path != CLOUD_POD_PATH) return null
    if (url.scheme != "https" && !(url.scheme == "http" && privateHost(host))) return null
    val port = if (url.port == -1) "" else ":${url.port}"
    return "${url.scheme}://$host$port$path"
  }

  /** Whether `value` is `route` (such as `/api/events/android`) on a pod. */
  fun allows(value: String, route: String): Boolean =
    value.endsWith(route) && normalize(value.removeSuffix(route)) != null

  private fun privateHost(host: String): Boolean {
    if (host == "localhost" || host == "[::1]") return true
    val parts = host.split('.').map { it.toIntOrNull()?.takeIf { n -> n in 0..255 } ?: return false }
    if (parts.size != 4) return false
    val (first, second) = parts
    return first == 10 || first == 127 || (first == 192 && second == 168) ||
      (first == 172 && second in 16..31) || (first == 100 && second in 64..127)
  }
}
