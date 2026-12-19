package com.personalagent.core.network

import kotlinx.serialization.Serializable
import retrofit2.http.GET
import retrofit2.http.Query

const val ANDROID_DOWNLOAD_PATH = "/download"

@Serializable
data class AppUpdateResponse(
    val updateAvailable: Boolean,
    val versionName: String? = null,
    val versionCode: Int? = null,
    val notes: String? = null,
    val downloadUrl: String? = null,
    val sha256: String? = null,
)

interface AppUpdateApi {
    @GET(ANDROID_DOWNLOAD_PATH)
    suspend fun check(@Query("versionCode") versionCode: Int): AppUpdateResponse
}
