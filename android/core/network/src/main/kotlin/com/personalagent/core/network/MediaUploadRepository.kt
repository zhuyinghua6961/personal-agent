package com.personalagent.core.network

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.DraftAttachmentUploadResponse
import com.personalagent.core.model.SpeechTranscriptionResponse
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import okio.source
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.SocketTimeoutException
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class DownloadedFileResult(
    val uri: Uri,
    val mimeType: String,
    val displayName: String,
    val savedToDownloads: Boolean,
)

@Singleton
class MediaUploadRepository @Inject constructor(
    private val appConfig: AppConfig,
    @UploadClient private val uploadClient: OkHttpClient,
    @AsrClient private val asrClient: OkHttpClient,
    private val documentApi: DocumentApi,
    private val json: Json,
) {
    suspend fun uploadDraftAttachment(
        uploadKey: String,
        fileName: String,
        contentType: String?,
        contentLength: Long = -1L,
        openStream: () -> InputStream?,
    ): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val mediaType = contentType?.toMediaTypeOrNull() ?: OCTET_STREAM
            val streamingBody = object : RequestBody() {
                override fun contentType(): MediaType = mediaType
                override fun contentLength(): Long = contentLength
                override fun writeTo(sink: BufferedSink) {
                    val stream = openStream() ?: throw IOException("无法读取所选文件")
                    stream.source().use { source ->
                        sink.writeAll(source)
                    }
                }
            }
            val multipart = MultipartBody.Builder()
                .setType(MultipartBody.FORM)
                .addFormDataPart("file", fileName.ifBlank { "attachment" }, streamingBody)
                .build()
            val request = Request.Builder()
                .url("${appConfig.normalizedOrigin}/v1/attachments/drafts")
                .header("Idempotency-Key", uploadKey)
                .post(multipart)
                .build()

            uploadClient.newCall(request).awaitResponse().use { response ->
                val bodyString = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw ApiErrorParser.parseHttpError(
                        status = response.code,
                        rawBody = bodyString,
                        headers = response.headers,
                        fallbackMessage = "上传失败，请重试。",
                    )
                }
                json.decodeFromString<DraftAttachmentUploadResponse>(bodyString).id
            }
        }.recoverCatching { throwable ->
            if (throwable is CancellationException) throw throwable
            throw ApiErrorParser.fromThrowable(throwable, fallbackMessage = "上传失败，请重试。")
        }
    }

    suspend fun discardDraftAttachment(uploadKey: String) {
        withContext(Dispatchers.IO) {
            runCatching { documentApi.discardDraftAttachment(uploadKey) }
        }
    }

    suspend fun transcribeSpeech(wavBytes: ByteArray): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val wavBody = wavBytes.toRequestBody(AUDIO_WAV)
            val multipart = MultipartBody.Builder()
                .setType(MultipartBody.FORM)
                .addFormDataPart("file", "recording.wav", wavBody)
                .build()
            val request = Request.Builder()
                .url("${appConfig.normalizedOrigin}/v1/speech/transcriptions")
                .post(multipart)
                .build()

            asrClient.newCall(request).awaitResponse().use { response ->
                val bodyString = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    val parsed = ApiErrorParser.parseHttpError(
                        status = response.code,
                        rawBody = bodyString,
                        headers = response.headers,
                        fallbackMessage = "语音识别失败，请稍后再试。",
                    )
                    throw mapAsrError(parsed)
                }
                json.decodeFromString<SpeechTranscriptionResponse>(bodyString).text
            }
        }.recoverCatching { throwable ->
            if (throwable is CancellationException) throw throwable
            when (throwable) {
                is ApiException -> throw mapAsrError(throwable)
                is SocketTimeoutException -> throw ApiException(
                    status = 408,
                    code = "ASR_TIMEOUT",
                    message = "语音识别超时。请缩短录音后重试。",
                )
                else -> throw ApiException(
                    status = 0,
                    code = "ASR_FAILED",
                    message = "语音识别失败，请稍后再试。",
                )
            }
        }
    }

    suspend fun fetchPreviewPdfToCache(
        context: Context,
        conversationId: String,
        fileId: String,
    ): Result<File> = withContext(Dispatchers.IO) {
        runCatching {
            val cacheDir = File(context.cacheDir, "reader_preview").apply { mkdirs() }
            val target = File(cacheDir, "${conversationId}_${fileId}.pdf")
            if (target.isFile && target.length() > 0L) {
                return@runCatching target
            }
            val request = Request.Builder()
                .url("${appConfig.normalizedOrigin}/v1/conversations/$conversationId/files/$fileId/preview/pdf")
                .get()
                .build()
            uploadClient.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful) {
                    val raw = runCatching { response.body?.string() }.getOrNull()
                    val parsed = ApiErrorParser.parseHttpError(
                        status = response.code,
                        rawBody = raw,
                        headers = response.headers,
                        fallbackMessage = "无法加载预览，请重试或下载原件。",
                    )
                    throw ApiException(
                        status = parsed.status,
                        code = parsed.code,
                        message = mapFileReaderErrorMessage(parsed.status, parsed.message),
                        requestId = parsed.requestId,
                    )
                }
                val body = response.body ?: throw IOException("预览内容为空")
                val temp = File(cacheDir, "${conversationId}_${fileId}_${System.currentTimeMillis()}.tmp")
                try {
                    body.byteStream().use { input ->
                        FileOutputStream(temp).use { output ->
                            input.copyTo(output)
                        }
                    }
                    if (!temp.renameTo(target)) {
                        temp.copyTo(target, overwrite = true)
                        temp.delete()
                    }
                    target
                } catch (t: Throwable) {
                    temp.delete()
                    throw t
                }
            }
        }.recoverCatching { throwable ->
            if (throwable is CancellationException) throw throwable
            val parsed = ApiErrorParser.fromThrowable(throwable, fallbackMessage = "无法加载预览，请重试或下载原件。")
            throw ApiException(
                status = parsed.status,
                code = parsed.code,
                message = mapFileReaderErrorMessage(parsed.status, parsed.message),
                requestId = parsed.requestId,
            )
        }
    }

    suspend fun downloadConversationFile(
        context: Context,
        conversationId: String,
        fileId: String,
        fileName: String,
        preferredMimeType: String? = null,
    ): Result<DownloadedFileResult> = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder()
                .url("${appConfig.normalizedOrigin}/v1/conversations/$conversationId/files/$fileId")
                .get()
                .build()
            uploadClient.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful) {
                    val raw = runCatching { response.body?.string() }.getOrNull()
                    throw ApiErrorParser.parseHttpError(
                        status = response.code,
                        rawBody = raw,
                        headers = response.headers,
                        fallbackMessage = "文件下载失败，请重试。",
                    )
                }
                val body = response.body ?: throw IOException("响应内容为空")
                val safeName = sanitizeFileName(fileName)
                val mimeType = resolveDownloadMimeType(
                    fileName = safeName,
                    preferredMimeType = preferredMimeType,
                    responseContentType = response.header("Content-Type"),
                )
                body.byteStream().use { input ->
                    saveDownloadedStream(context, input, safeName, mimeType)
                }
            }
        }.recoverCatching { throwable ->
            if (throwable is CancellationException) throw throwable
            throw ApiErrorParser.fromThrowable(throwable, fallbackMessage = "文件下载失败，请重试。")
        }
    }

    private fun saveDownloadedStream(
        context: Context,
        input: InputStream,
        safeName: String,
        mimeType: String,
    ): DownloadedFileResult {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val targetName = deduplicateDownloadDisplayName(resolver, safeName)
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, targetName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            if (uri != null) {
                try {
                    resolver.openOutputStream(uri)?.use { out ->
                        input.copyTo(out)
                    } ?: throw IOException("无法写入下载目录")
                    val complete = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                    resolver.update(uri, complete, null, null)
                    val resolvedName = queryDisplayName(resolver, uri) ?: targetName
                    return DownloadedFileResult(
                        uri = uri,
                        mimeType = mimeType,
                        displayName = resolvedName,
                        savedToDownloads = true,
                    )
                } catch (e: Throwable) {
                    runCatching { resolver.delete(uri, null, null) }
                    throw e
                }
            }
        }

        val dir = File(File(context.cacheDir, "downloads"), System.currentTimeMillis().toString()).apply { mkdirs() }
        val target = File(dir, safeName)
        FileOutputStream(target).use { out ->
            input.copyTo(out)
        }
        val providerUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            target,
        )
        return DownloadedFileResult(
            uri = providerUri,
            mimeType = mimeType,
            displayName = safeName,
            savedToDownloads = false,
        )
    }

    private fun deduplicateDownloadDisplayName(resolver: ContentResolver, safeName: String): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return safeName
        val (stem, ext) = splitFileName(safeName)
        val existing = mutableSetOf<String>()
        val likePattern = if (ext.isNotEmpty()) "$stem%.$ext" else "$stem%"
        runCatching {
            resolver.query(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                arrayOf(MediaStore.Downloads.DISPLAY_NAME),
                "${MediaStore.Downloads.DISPLAY_NAME} LIKE ?",
                arrayOf(likePattern),
                null,
            )?.use { cursor ->
                val idx = cursor.getColumnIndex(MediaStore.Downloads.DISPLAY_NAME)
                if (idx >= 0) {
                    while (cursor.moveToNext()) {
                        cursor.getString(idx)?.let { existing.add(it) }
                    }
                }
            }
        }
        return deduplicateFileName(safeName, existing)
    }

    private fun queryDisplayName(resolver: ContentResolver, uri: Uri): String? = runCatching {
        resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(MediaStore.Downloads.DISPLAY_NAME)
                if (idx >= 0) cursor.getString(idx) else null
            } else {
                null
            }
        }
    }.getOrNull()

    private fun mapAsrError(err: ApiException): ApiException {
        val message = when {
            err.status == 408 || err.status == 504 -> "语音识别超时。请缩短录音后重试。"
            err.code.startsWith("ASR_") -> err.message
            else -> "语音识别失败，请稍后再试。"
        }
        return ApiException(
            status = err.status,
            code = err.code,
            message = message,
            requestId = err.requestId,
        )
    }

    private fun sanitizeFileName(raw: String): String {
        val clean = raw.replace(Regex("[\\\\/:*?\"<>|]"), "_").trim()
        return clean.ifBlank { "download" }
    }

    companion object {
        private val OCTET_STREAM = "application/octet-stream".toMediaType()
        private val AUDIO_WAV = "audio/wav".toMediaType()
        private const val GENERIC_MIME = "application/octet-stream"

        private val EXTENSION_MIME_MAP = mapOf(
            "pdf" to "application/pdf",
            "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "doc" to "application/msword",
            "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "xls" to "application/vnd.ms-excel",
            "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "ppt" to "application/vnd.ms-powerpoint",
            "csv" to "text/csv",
            "md" to "text/markdown",
            "markdown" to "text/markdown",
            "txt" to "text/plain",
            "json" to "application/json",
            "html" to "text/html",
            "htm" to "text/html",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "webp" to "image/webp",
            "gif" to "image/gif",
            "zip" to "application/zip",
        )

        fun splitFileName(fileName: String): Pair<String, String> {
            val dot = fileName.lastIndexOf('.')
            if (dot <= 0 || dot >= fileName.length - 1) return fileName to ""
            return fileName.substring(0, dot) to fileName.substring(dot + 1)
        }

        fun deduplicateFileName(fileName: String, existingNames: Set<String>): String {
            val existingLower = existingNames.mapTo(HashSet(existingNames.size)) { it.lowercase() }
            if (fileName.lowercase() !in existingLower) return fileName
            val (stem, ext) = splitFileName(fileName)
            var index = 1
            while (index < 10_000) {
                val candidate = if (ext.isNotEmpty()) "$stem ($index).$ext" else "$stem ($index)"
                if (candidate.lowercase() !in existingLower) return candidate
                index++
            }
            val stamp = System.currentTimeMillis()
            return if (ext.isNotEmpty()) "${stem}_$stamp.$ext" else "${stem}_$stamp"
        }

        fun resolveDownloadMimeType(
            fileName: String,
            preferredMimeType: String? = null,
            responseContentType: String? = null,
        ): String {
            fun normalize(raw: String?): String? = raw
                ?.substringBefore(';')
                ?.trim()
                ?.lowercase()
                ?.takeIf { it.isNotEmpty() && it != GENERIC_MIME }

            normalize(preferredMimeType)?.let { return it }
            normalize(responseContentType)?.let { return it }
            val ext = splitFileName(fileName).second.lowercase()
            if (ext.isNotEmpty()) {
                EXTENSION_MIME_MAP[ext]?.let { return it }
                runCatching { MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) }
                    .getOrNull()
                    ?.let(::normalize)
                    ?.let { return it }
            }
            return GENERIC_MIME
        }
    }

    private suspend fun Call.awaitResponse(): Response = suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (cont.isActive) cont.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                if (cont.isActive) {
                    cont.resume(response)
                } else {
                    response.close()
                }
            }
        })
    }
}
