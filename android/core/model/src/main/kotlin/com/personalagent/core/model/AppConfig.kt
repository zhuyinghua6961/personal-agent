package com.personalagent.core.model

data class AppConfig(
    val apiBaseUrl: String,
    val selfServiceEnabled: Boolean,
    val isDebug: Boolean,
    val versionName: String = "0.1.0-dev",
    val versionCode: Int = 1,
) {
    /** Normalized base URL without trailing slash, suitable for composing web links or Retrofit base URL. */
    val normalizedOrigin: String = apiBaseUrl.trim().trimEnd('/')

    /** Retrofit requires base URLs to end with '/'. */
    val retrofitBaseUrl: String = "$normalizedOrigin/"

    fun resolveWebUrl(path: String): String {
        val cleanPath = if (path.startsWith("/")) path else "/$path"
        return "$normalizedOrigin$cleanPath"
    }
}
