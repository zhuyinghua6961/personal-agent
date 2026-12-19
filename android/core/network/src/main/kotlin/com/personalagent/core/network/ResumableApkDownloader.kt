package com.personalagent.core.network

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.coroutines.coroutineContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class ApkDownloadTarget(
    val versionName: String,
    val versionCode: Int,
    val url: String,
    val sha256: String? = null,
)

data class ApkVerificationResult(
    val ok: Boolean,
    val errorCode: String = "APK_INVALID",
    val errorMessage: String? = null,
)

sealed interface ApkDownloadEvent {
    data class Progress(
        val downloadedBytes: Long,
        val totalBytes: Long?,
    ) : ApkDownloadEvent

    data object Verifying : ApkDownloadEvent

    data class Completed(
        val file: File,
        val totalBytes: Long,
    ) : ApkDownloadEvent
}

sealed interface ApkDownloadOutcome {
    data class Completed(
        val file: File,
        val totalBytes: Long,
    ) : ApkDownloadOutcome

    data class Failed(
        val message: String,
        val code: String,
        val downloadedBytes: Long,
        val totalBytes: Long?,
        val canResume: Boolean,
    ) : ApkDownloadOutcome
}

data class SavedApkState(
    val completedFile: File? = null,
    val completedBytes: Long = 0L,
    val partialBytes: Long = 0L,
    val totalBytes: Long? = null,
)

@Serializable
data class ApkDownloadMetadata(
    val versionCode: Int,
    val versionName: String,
    val url: String,
    val expectedSha256: String? = null,
    val etag: String? = null,
    val lastModified: String? = null,
    val totalBytes: Long? = null,
)

data class ParsedContentRange(
    val start: Long?,
    val end: Long?,
    val total: Long?,
)

@Singleton
class ResumableApkDownloader @Inject constructor(
    @ApkDownloadClient private val client: OkHttpClient,
    private val json: Json,
) {
    fun finalApkFile(updatesDir: File, versionCode: Int): File =
        File(updatesDir, "update-v$versionCode.apk")

    fun partialApkFile(updatesDir: File, versionCode: Int): File =
        File(updatesDir, "update-v$versionCode.apk.part")

    fun verifyingApkFile(updatesDir: File, versionCode: Int): File =
        File(updatesDir, "update-v$versionCode.verify.apk")

    fun metadataFile(updatesDir: File, versionCode: Int): File =
        File(updatesDir, "update-v$versionCode.meta.json")

    fun cleanupStaleFiles(
        updatesDir: File,
        currentInstalledVersionCode: Int,
        keepVersionCode: Int? = null,
    ) {
        if (!updatesDir.isDirectory) return
        val files = updatesDir.listFiles() ?: return
        for (file in files) {
            val match = UPDATE_FILE_VERSION_REGEX.find(file.name) ?: continue
            val versionCode = match.groupValues[1].toIntOrNull() ?: continue
            val isStaleInstalled = versionCode <= currentInstalledVersionCode
            val isOtherVersion = keepVersionCode != null && versionCode != keepVersionCode
            val isOrphanVerify = file.name.endsWith(".verify.apk")
            if (isStaleInstalled || isOtherVersion || isOrphanVerify) {
                runCatching { file.delete() }
            }
        }
    }

    fun clearTargetFiles(updatesDir: File, versionCode: Int) {
        runCatching { partialApkFile(updatesDir, versionCode).delete() }
        runCatching { metadataFile(updatesDir, versionCode).delete() }
        runCatching { verifyingApkFile(updatesDir, versionCode).delete() }
        runCatching { finalApkFile(updatesDir, versionCode).delete() }
    }

    fun clearPartialFiles(updatesDir: File, versionCode: Int) {
        runCatching { partialApkFile(updatesDir, versionCode).delete() }
        runCatching { metadataFile(updatesDir, versionCode).delete() }
        runCatching { verifyingApkFile(updatesDir, versionCode).delete() }
    }

    suspend fun inspectSavedState(
        updatesDir: File,
        target: ApkDownloadTarget,
        verifyApk: (File, ApkDownloadTarget) -> ApkVerificationResult,
    ): SavedApkState = withContext(Dispatchers.IO) {
        val expectedSha = normalizeSha256(target.sha256)
        if (!target.sha256.isNullOrBlank() && expectedSha == null) {
            return@withContext SavedApkState()
        }
        val completed = finalApkFile(updatesDir, target.versionCode)
        if (completed.isFile && completed.length() > 0L) {
            val shaOk = expectedSha == null || computeFileSha256(completed) == expectedSha
            val apkOk = shaOk && verifyApk(completed, target).ok
            if (apkOk) {
                return@withContext SavedApkState(
                    completedFile = completed,
                    completedBytes = completed.length(),
                    partialBytes = completed.length(),
                    totalBytes = completed.length(),
                )
            } else {
                runCatching { completed.delete() }
            }
        }
        val part = partialApkFile(updatesDir, target.versionCode)
        val meta = readMetadata(metadataFile(updatesDir, target.versionCode))
        if (part.isFile && part.length() > 0L && canResumeFrom(meta, target, expectedSha)) {
            SavedApkState(
                partialBytes = part.length(),
                totalBytes = meta?.totalBytes,
            )
        } else {
            SavedApkState()
        }
    }

    suspend fun download(
        updatesDir: File,
        target: ApkDownloadTarget,
        currentInstalledVersionCode: Int,
        requireHttps: Boolean,
        verifyApk: (File, ApkDownloadTarget) -> ApkVerificationResult,
        onEvent: (ApkDownloadEvent) -> Unit,
    ): ApkDownloadOutcome = withContext(Dispatchers.IO) {
        if (requireHttps && !target.url.startsWith("https://", ignoreCase = true)) {
            return@withContext ApkDownloadOutcome.Failed(
                message = "下载地址不安全，请使用 HTTPS 或改用浏览器下载。",
                code = "INSECURE_URL",
                downloadedBytes = 0L,
                totalBytes = null,
                canResume = false,
            )
        }

        val expectedSha: String? = if (target.sha256.isNullOrBlank()) {
            null
        } else {
            normalizeSha256(target.sha256) ?: return@withContext ApkDownloadOutcome.Failed(
                message = "发布信息的 SHA-256 格式无效，请改用浏览器下载或联系管理员。",
                code = "PUBLISH_HASH_INVALID",
                downloadedBytes = 0L,
                totalBytes = null,
                canResume = false,
            )
        }

        updatesDir.mkdirs()
        cleanupStaleFiles(updatesDir, currentInstalledVersionCode, keepVersionCode = target.versionCode)

        val finalFile = finalApkFile(updatesDir, target.versionCode)
        if (finalFile.isFile && finalFile.length() > 0L) {
            onEvent(ApkDownloadEvent.Verifying)
            val shaOk = expectedSha == null || computeFileSha256(finalFile) == expectedSha
            val verified = if (shaOk) verifyApk(finalFile, target) else ApkVerificationResult(false, "SHA256_MISMATCH")
            if (verified.ok) {
                val len = finalFile.length()
                onEvent(ApkDownloadEvent.Completed(finalFile, len))
                return@withContext ApkDownloadOutcome.Completed(finalFile, len)
            } else {
                runCatching { finalFile.delete() }
            }
        }

        val partFile = partialApkFile(updatesDir, target.versionCode)
        val metaFile = metadataFile(updatesDir, target.versionCode)

        for (attempt in 0..1) {
            coroutineContext.ensureActive()
            val savedMeta = readMetadata(metaFile)
            var existingBytes = if (partFile.isFile) partFile.length() else 0L
            val resumeMeta = if (existingBytes > 0L && canResumeFrom(savedMeta, target, expectedSha)) {
                savedMeta
            } else {
                if (existingBytes > 0L || metaFile.exists()) {
                    clearPartialFiles(updatesDir, target.versionCode)
                }
                existingBytes = 0L
                null
            }

            val requestBuilder = Request.Builder()
                .url(target.url)
                .header("Accept-Encoding", "identity")
            if (resumeMeta != null && existingBytes > 0L) {
                requestBuilder.header("Range", "bytes=$existingBytes-")
                val ifRange = resumeMeta.etag ?: resumeMeta.lastModified
                if (!ifRange.isNullOrBlank()) {
                    requestBuilder.header("If-Range", ifRange)
                }
            }

            val response = try {
                client.newCall(requestBuilder.build()).awaitResponse()
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                return@withContext ApkDownloadOutcome.Failed(
                    message = "网络中断，下载已保留进度，可点击继续下载。",
                    code = "NETWORK_ERROR",
                    downloadedBytes = if (partFile.isFile) partFile.length() else 0L,
                    totalBytes = resumeMeta?.totalBytes,
                    canResume = partFile.isFile && partFile.length() > 0L,
                )
            }

            val outcome = response.use { res ->
                if (requireHttps && !res.request.url.isHttps) {
                    clearPartialFiles(updatesDir, target.versionCode)
                    return@use StepResult.Done(
                        ApkDownloadOutcome.Failed(
                            message = "下载跳转到了非 HTTPS 地址，已停止下载。",
                            code = "INSECURE_REDIRECT",
                            downloadedBytes = 0L,
                            totalBytes = null,
                            canResume = false,
                        ),
                    )
                }

                val code = res.code
                val contentType = res.header("Content-Type").orEmpty().lowercase()
                if (contentType.startsWith("text/html")) {
                    clearPartialFiles(updatesDir, target.versionCode)
                    return@use StepResult.Done(
                        ApkDownloadOutcome.Failed(
                            message = "下载地址返回了网页而非安装包，请改用浏览器下载。",
                            code = "INVALID_CONTENT_TYPE",
                            downloadedBytes = 0L,
                            totalBytes = null,
                            canResume = false,
                        ),
                    )
                }

                if (code == 416 && resumeMeta != null && existingBytes > 0L) {
                    val range = parseContentRange(res.header("Content-Range"))
                    if (range?.total != null && range.total == existingBytes) {
                        return@use StepResult.VerifyOnly(expectedTotal = range.total)
                    }
                    clearPartialFiles(updatesDir, target.versionCode)
                    return@use StepResult.Restart
                }

                if (code == 404 || code == 410) {
                    clearPartialFiles(updatesDir, target.versionCode)
                    return@use StepResult.Done(
                        ApkDownloadOutcome.Failed(
                            message = "安装包不存在或已更新，请重新检查更新或改用浏览器下载。",
                            code = "HTTP_$code",
                            downloadedBytes = 0L,
                            totalBytes = null,
                            canResume = false,
                        ),
                    )
                }

                if (code != 200 && code != 206) {
                    val keptBytes = if (partFile.isFile) partFile.length() else 0L
                    return@use StepResult.Done(
                        ApkDownloadOutcome.Failed(
                            message = "下载失败（HTTP $code），请重试。",
                            code = "HTTP_$code",
                            downloadedBytes = keptBytes,
                            totalBytes = resumeMeta?.totalBytes,
                            canResume = keptBytes > 0L && resumeMeta != null,
                        ),
                    )
                }

                val resEtag = strongEtag(res.header("ETag"))
                val resLastModified = res.header("Last-Modified")?.trim()?.takeIf { it.isNotEmpty() }
                val contentLength = res.body?.contentLength()?.takeIf { it >= 0L }

                val append: Boolean
                val startOffset: Long
                val totalBytes: Long?
                val metaToSave: ApkDownloadMetadata

                if (code == 206 && resumeMeta != null && existingBytes > 0L) {
                    val range = parseContentRange(res.header("Content-Range"))
                    val validatorConflict =
                        (resumeMeta.etag != null && resEtag != null && resumeMeta.etag != resEtag) ||
                            (resumeMeta.etag == null && resumeMeta.lastModified != null && resLastModified != null && resumeMeta.lastModified != resLastModified)
                    val rangeValid = range != null &&
                        range.start == existingBytes &&
                        range.end != null &&
                        range.end >= range.start &&
                        (range.total == null || range.total > range.end)
                    if (validatorConflict || !rangeValid) {
                        clearPartialFiles(updatesDir, target.versionCode)
                        return@use StepResult.Restart
                    }
                    append = true
                    startOffset = existingBytes
                    totalBytes = range!!.total ?: resumeMeta.totalBytes ?: contentLength?.let { existingBytes + it }
                    metaToSave = resumeMeta.copy(
                        etag = resEtag ?: resumeMeta.etag,
                        lastModified = resLastModified ?: resumeMeta.lastModified,
                        totalBytes = totalBytes,
                    )
                } else {
                    append = false
                    startOffset = 0L
                    totalBytes = contentLength
                    metaToSave = ApkDownloadMetadata(
                        versionCode = target.versionCode,
                        versionName = target.versionName,
                        url = target.url,
                        expectedSha256 = expectedSha,
                        etag = resEtag,
                        lastModified = resLastModified,
                        totalBytes = totalBytes,
                    )
                }

                val body = res.body ?: run {
                    return@use StepResult.Done(
                        ApkDownloadOutcome.Failed(
                            message = "下载响应为空，请重试。",
                            code = "EMPTY_BODY",
                            downloadedBytes = startOffset,
                            totalBytes = totalBytes,
                            canResume = startOffset > 0L,
                        ),
                    )
                }

                writeMetadata(metaFile, metaToSave)
                onEvent(ApkDownloadEvent.Progress(startOffset, totalBytes))

                var downloaded = startOffset
                var lastEmitAt = 0L
                var lastPercent = -1
                val buffer = ByteArray(STREAM_BUFFER_SIZE)
                try {
                    body.byteStream().use { input ->
                        FileOutputStream(partFile, append).use { output ->
                            while (true) {
                                coroutineContext.ensureActive()
                                val read = input.read(buffer)
                                if (read == -1) break
                                output.write(buffer, 0, read)
                                downloaded += read
                                val now = System.currentTimeMillis()
                                val percent = if (totalBytes != null && totalBytes > 0L) {
                                    ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 100)
                                } else {
                                    -1
                                }
                                if (now - lastEmitAt >= PROGRESS_THROTTLE_MS ||
                                    (percent >= 0 && percent != lastPercent)
                                ) {
                                    lastEmitAt = now
                                    lastPercent = percent
                                    onEvent(ApkDownloadEvent.Progress(downloaded, totalBytes))
                                }
                            }
                            output.fd.sync()
                        }
                    }
                    onEvent(ApkDownloadEvent.Progress(downloaded, totalBytes))
                    StepResult.VerifyOnly(expectedTotal = totalBytes)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: IOException) {
                    val kept = if (partFile.isFile) partFile.length() else downloaded
                    StepResult.Done(
                        ApkDownloadOutcome.Failed(
                            message = "下载中断，已保存进度，可点击继续下载。",
                            code = "STREAM_ERROR",
                            downloadedBytes = kept,
                            totalBytes = totalBytes,
                            canResume = kept > 0L,
                        ),
                    )
                }
            }

            when (outcome) {
                is StepResult.Done -> return@withContext outcome.outcome
                StepResult.Restart -> {
                    if (attempt == 1) {
                        return@withContext ApkDownloadOutcome.Failed(
                            message = "服务端安装包发生变化且重试失败，请重试下载。",
                            code = "RANGE_RESTART_FAILED",
                            downloadedBytes = 0L,
                            totalBytes = null,
                            canResume = false,
                        )
                    }
                    continue
                }
                is StepResult.VerifyOnly -> {
                    val actualLength = if (partFile.isFile) partFile.length() else 0L
                    if (actualLength <= 0L) {
                        clearPartialFiles(updatesDir, target.versionCode)
                        return@withContext ApkDownloadOutcome.Failed(
                            message = "安装包内容为空，请重试下载。",
                            code = "EMPTY_FILE",
                            downloadedBytes = 0L,
                            totalBytes = outcome.expectedTotal,
                            canResume = false,
                        )
                    }
                    if (outcome.expectedTotal != null && actualLength != outcome.expectedTotal) {
                        val canResume = actualLength < outcome.expectedTotal
                        if (!canResume) {
                            clearPartialFiles(updatesDir, target.versionCode)
                        }
                        return@withContext ApkDownloadOutcome.Failed(
                            message = if (canResume) {
                                "下载未完成，已保存进度，可点击继续下载。"
                            } else {
                                "安装包大小异常，请重新下载。"
                            },
                            code = "INCOMPLETE_FILE",
                            downloadedBytes = if (canResume) actualLength else 0L,
                            totalBytes = outcome.expectedTotal,
                            canResume = canResume,
                        )
                    }

                    onEvent(ApkDownloadEvent.Verifying)
                    coroutineContext.ensureActive()

                    if (expectedSha != null) {
                        val actualSha = computeFileSha256(partFile)
                        if (actualSha != expectedSha) {
                            clearPartialFiles(updatesDir, target.versionCode)
                            return@withContext ApkDownloadOutcome.Failed(
                                message = "安装包 SHA-256 校验未通过，文件可能已损坏，请重新下载。",
                                code = "SHA256_MISMATCH",
                                downloadedBytes = 0L,
                                totalBytes = outcome.expectedTotal,
                                canResume = false,
                            )
                        }
                    }

                    val verifyingFile = verifyingApkFile(updatesDir, target.versionCode)
                    runCatching { verifyingFile.delete() }
                    if (!moveFile(partFile, verifyingFile)) {
                        clearPartialFiles(updatesDir, target.versionCode)
                        return@withContext ApkDownloadOutcome.Failed(
                            message = "无法保存安装包，请检查存储空间后重试。",
                            code = "IO_ERROR",
                            downloadedBytes = 0L,
                            totalBytes = outcome.expectedTotal,
                            canResume = false,
                        )
                    }

                    val verification = verifyApk(verifyingFile, target)
                    if (!verification.ok) {
                        runCatching { verifyingFile.delete() }
                        runCatching { metaFile.delete() }
                        return@withContext ApkDownloadOutcome.Failed(
                            message = verification.errorMessage ?: "安装包校验失败，请改用浏览器下载或重试。",
                            code = verification.errorCode,
                            downloadedBytes = 0L,
                            totalBytes = null,
                            canResume = false,
                        )
                    }

                    runCatching { finalFile.delete() }
                    if (!moveFile(verifyingFile, finalFile)) {
                        runCatching { verifyingFile.delete() }
                        runCatching { metaFile.delete() }
                        return@withContext ApkDownloadOutcome.Failed(
                            message = "无法完成安装包保存，请重试。",
                            code = "IO_ERROR",
                            downloadedBytes = 0L,
                            totalBytes = null,
                            canResume = false,
                        )
                    }
                    runCatching { metaFile.delete() }
                    val finalLen = finalFile.length()
                    onEvent(ApkDownloadEvent.Completed(finalFile, finalLen))
                    return@withContext ApkDownloadOutcome.Completed(finalFile, finalLen)
                }
            }
        }

        ApkDownloadOutcome.Failed(
            message = "下载失败，请重试。",
            code = "DOWNLOAD_FAILED",
            downloadedBytes = 0L,
            totalBytes = null,
            canResume = false,
        )
    }

    private fun canResumeFrom(
        meta: ApkDownloadMetadata?,
        target: ApkDownloadTarget,
        expectedSha: String?,
    ): Boolean {
        if (meta == null) return false
        if (meta.versionCode != target.versionCode || meta.url != target.url) return false
        if (meta.expectedSha256 != expectedSha) return false
        // Allow resume only when we have a strong validator or an end-to-end SHA-256 check.
        return !meta.etag.isNullOrBlank() || !meta.lastModified.isNullOrBlank() || expectedSha != null
    }

    private fun readMetadata(file: File): ApkDownloadMetadata? = runCatching {
        if (!file.isFile) return null
        json.decodeFromString<ApkDownloadMetadata>(file.readText(Charsets.UTF_8))
    }.getOrNull()

    private fun writeMetadata(file: File, meta: ApkDownloadMetadata) {
        val temp = File(file.parentFile, "${file.name}.tmp")
        temp.writeText(json.encodeToString(meta), Charsets.UTF_8)
        if (!temp.renameTo(file)) {
            temp.copyTo(file, overwrite = true)
            temp.delete()
        }
    }

    private fun moveFile(source: File, destination: File): Boolean {
        if (source.renameTo(destination)) return true
        return runCatching {
            source.copyTo(destination, overwrite = true)
            source.delete()
            true
        }.getOrDefault(false)
    }

    private sealed interface StepResult {
        data class Done(val outcome: ApkDownloadOutcome) : StepResult
        data object Restart : StepResult
        data class VerifyOnly(val expectedTotal: Long?) : StepResult
    }

    companion object {
        private const val STREAM_BUFFER_SIZE = 32 * 1024
        private const val PROGRESS_THROTTLE_MS = 120L
        private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")
        private val CONTENT_RANGE_FULL_REGEX = Regex("""^bytes\s+(\d+)-(\d+)/(\d+|\*)$""", RegexOption.IGNORE_CASE)
        private val CONTENT_RANGE_UNSAT_REGEX = Regex("""^bytes\s+\*/(\d+)$""", RegexOption.IGNORE_CASE)
        private val UPDATE_FILE_VERSION_REGEX = Regex("""^update-v(\d+)\.(?:apk|apk\.part|verify\.apk|meta\.json)$""")

        fun normalizeSha256(raw: String?): String? {
            val cleaned = raw?.trim()?.lowercase() ?: return null
            return cleaned.takeIf { SHA256_REGEX.matches(it) }
        }

        fun strongEtag(raw: String?): String? {
            val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            if (trimmed.startsWith("W/", ignoreCase = true)) return null
            return trimmed
        }

        fun parseContentRange(raw: String?): ParsedContentRange? {
            val trimmed = raw?.trim() ?: return null
            CONTENT_RANGE_FULL_REGEX.matchEntire(trimmed)?.let { m ->
                val start = m.groupValues[1].toLongOrNull() ?: return null
                val end = m.groupValues[2].toLongOrNull() ?: return null
                val totalRaw = m.groupValues[3]
                val total = if (totalRaw == "*") null else totalRaw.toLongOrNull() ?: return null
                return ParsedContentRange(start = start, end = end, total = total)
            }
            CONTENT_RANGE_UNSAT_REGEX.matchEntire(trimmed)?.let { m ->
                val total = m.groupValues[1].toLongOrNull() ?: return null
                return ParsedContentRange(start = null, end = null, total = total)
            }
            return null
        }

        fun computeFileSha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(64 * 1024)
            FileInputStream(file).use { input ->
                while (true) {
                    val read = input.read(buffer)
                    if (read == -1) break
                    digest.update(buffer, 0, read)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }
    }

    private suspend fun Call.awaitResponse(): Response = suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (cont.isActive) cont.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                if (cont.isActive) cont.resume(response) else response.close()
            }
        })
    }
}
