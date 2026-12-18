package com.personalagent.core.network

import com.personalagent.core.model.ApiException
import com.personalagent.core.model.AppConfig
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import java.io.ByteArrayInputStream

class MediaUploadRepositoryTest {
    private lateinit var server: MockWebServer
    private lateinit var repository: MediaUploadRepository

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val json = Json {
            ignoreUnknownKeys = true
            encodeDefaults = false
            explicitNulls = false
        }
        val origin = server.url("/").toString().trimEnd('/')
        val client = OkHttpClient.Builder().build()
        val retrofit = Retrofit.Builder()
            .baseUrl("$origin/")
            .client(client)
            .addConverterFactory(json.asConverterFactory("application/json; charset=utf-8".toMediaType()))
            .build()
        repository = MediaUploadRepository(
            appConfig = AppConfig(apiBaseUrl = origin, selfServiceEnabled = true, isDebug = false),
            uploadClient = client,
            asrClient = client,
            documentApi = retrofit.create(DocumentApi::class.java),
            json = json,
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun uploadDraftAttachmentSendsIdempotencyKeyAndMultipartFile() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"id":"att-123"}"""))

        val payload = "hello,csv".toByteArray()
        val result = repository.uploadDraftAttachment(
            uploadKey = "key-999",
            fileName = "report.csv",
            contentType = "text/csv",
            contentLength = payload.size.toLong(),
            openStream = { ByteArrayInputStream(payload) },
        )

        assertTrue(result.isSuccess)
        assertEquals("att-123", result.getOrThrow())

        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/v1/attachments/drafts", req.path)
        assertEquals("key-999", req.getHeader("Idempotency-Key"))
        val body = req.body.readUtf8()
        assertTrue(body.contains("name=\"file\""))
        assertTrue(body.contains("filename=\"report.csv\""))
        assertTrue(body.contains("hello,csv"))
    }

    @Test
    fun transcribeSpeechMapsSuccessAsrErrorsAndTimeouts() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"text":"你好世界"}"""))
        val ok = repository.transcribeSpeech(ByteArray(44))
        assertEquals("你好世界", ok.getOrThrow())
        val okReq = server.takeRequest()
        assertEquals("/v1/speech/transcriptions", okReq.path)
        assertTrue(okReq.body.readUtf8().contains("filename=\"recording.wav\""))

        server.enqueue(
            MockResponse()
                .setResponseCode(400)
                .setBody("""{"error":{"code":"ASR_AUDIO_TOO_LONG","message":"音频时长超出限制"}}"""),
        )
        val asrErr = repository.transcribeSpeech(ByteArray(44)).exceptionOrNull() as ApiException
        assertEquals("音频时长超出限制", asrErr.message)

        server.enqueue(MockResponse().setResponseCode(504).setBody("""{"error":{"code":"TIMEOUT","message":"timeout"}}"""))
        val timeoutErr = repository.transcribeSpeech(ByteArray(44)).exceptionOrNull() as ApiException
        assertEquals("语音识别超时。请缩短录音后重试。", timeoutErr.message)
    }

    @Test
    fun resolveDownloadMimeTypeAvoidsOctetStreamAndInfersPdfOfficeTypes() {
        assertEquals(
            "application/pdf",
            MediaUploadRepository.resolveDownloadMimeType(
                fileName = "三楼的窗.pdf",
                preferredMimeType = null,
                responseContentType = "application/octet-stream",
            ),
        )
        assertEquals(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            MediaUploadRepository.resolveDownloadMimeType(
                fileName = "报告.docx",
                preferredMimeType = "application/octet-stream",
                responseContentType = "application/octet-stream",
            ),
        )
        assertEquals(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            MediaUploadRepository.resolveDownloadMimeType(
                fileName = "统计.xlsx",
                preferredMimeType = null,
                responseContentType = null,
            ),
        )
    }

    @Test
    fun deduplicateFileNamePreservesExtensionForRepeatedDownloads() {
        assertEquals(
            "三楼的窗.pdf",
            MediaUploadRepository.deduplicateFileName("三楼的窗.pdf", emptySet()),
        )
        assertEquals(
            "三楼的窗 (1).pdf",
            MediaUploadRepository.deduplicateFileName("三楼的窗.pdf", setOf("三楼的窗.pdf")),
        )
        assertEquals(
            "三楼的窗 (2).pdf",
            MediaUploadRepository.deduplicateFileName(
                "三楼的窗.pdf",
                setOf("三楼的窗.pdf", "三楼的窗 (1).pdf"),
            ),
        )
    }
}
