package com.personalagent.core.network

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class ResumableApkDownloaderTest {
    @get:Rule
    val tempDir = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var downloader: ResumableApkDownloader
    private lateinit var updatesDir: File

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val json = Json {
            ignoreUnknownKeys = true
            encodeDefaults = false
            explicitNulls = false
        }
        val client = OkHttpClient.Builder()
            .followRedirects(true)
            .build()
        downloader = ResumableApkDownloader(client, json)
        updatesDir = tempDir.newFolder("updates")
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun sha256Of(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun parsesContentRangeAndStrongEtagCorrectly() {
        assertEquals(ParsedContentRange(10, 19, 100), ResumableApkDownloader.parseContentRange("bytes 10-19/100"))
        assertEquals(ParsedContentRange(0, 5, null), ResumableApkDownloader.parseContentRange("bytes 0-5/*"))
        assertEquals(ParsedContentRange(null, null, 200), ResumableApkDownloader.parseContentRange("bytes */200"))
        assertNull(ResumableApkDownloader.parseContentRange("items 0-10/100"))

        assertEquals("\"abc123\"", ResumableApkDownloader.strongEtag("\"abc123\""))
        assertNull(ResumableApkDownloader.strongEtag("W/\"weak\""))
        assertNull(ResumableApkDownloader.strongEtag("   "))
    }

    @Test
    fun resumesPartialDownloadWithRangeIfRangeAndFollowsRedirectAndVerifiesSha256() = runTest {
        val fullPayload = ByteArray(1024) { idx -> (idx % 199).toByte() }
        val expectedSha = sha256Of(fullPayload)
        val partialBytes = fullPayload.copyOfRange(0, 400)
        val remainingBytes = fullPayload.copyOfRange(400, fullPayload.size)

        val partFile = downloader.partialApkFile(updatesDir, 10)
        partFile.writeBytes(partialBytes)
        val metaFile = downloader.metadataFile(updatesDir, 10)
        val targetUrl = server.url("/download").toString()
        metaFile.writeText(
            """{"versionCode":10,"versionName":"1.0.0","url":"$targetUrl","expectedSha256":"$expectedSha","etag":"\"v10\"","totalBytes":${fullPayload.size}}""",
        )

        var sawRangeHeader = ""
        var sawIfRangeHeader = ""
        var sawAuthHeader: String? = null
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.path) {
                    "/download" -> MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", server.url("/cdn/app-10.apk").toString())
                    "/cdn/app-10.apk" -> {
                        sawRangeHeader = request.getHeader("Range").orEmpty()
                        sawIfRangeHeader = request.getHeader("If-Range").orEmpty()
                        sawAuthHeader = request.getHeader("Authorization")
                        MockResponse()
                            .setResponseCode(206)
                            .addHeader("Content-Type", "application/vnd.android.package-archive")
                            .addHeader("ETag", "\"v10\"")
                            .addHeader("Content-Range", "bytes 400-${fullPayload.size - 1}/${fullPayload.size}")
                            .setBody(Buffer().write(remainingBytes))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }

        val outcome = downloader.download(
            updatesDir = updatesDir,
            target = ApkDownloadTarget("1.0.0", 10, targetUrl, expectedSha.uppercase()),
            currentInstalledVersionCode = 9,
            requireHttps = false,
            verifyApk = { _, _ -> ApkVerificationResult(ok = true) },
            onEvent = {},
        )

        assertTrue(outcome is ApkDownloadOutcome.Completed)
        val completed = outcome as ApkDownloadOutcome.Completed
        assertArrayEquals(fullPayload, completed.file.readBytes())
        assertEquals("bytes=400-", sawRangeHeader)
        assertEquals("\"v10\"", sawIfRangeHeader)
        assertNull(sawAuthHeader)
        assertFalse(metaFile.exists())
        assertFalse(partFile.exists())
    }

    @Test
    fun restartsCleanlyWhenServerReturns200IgnoringRange() = runTest {
        val fullPayload = "PK\u0003\u0004new-apk-content-v11".toByteArray()
        val expectedSha = sha256Of(fullPayload)
        val targetUrl = server.url("/apk").toString()

        downloader.partialApkFile(updatesDir, 11).writeBytes("stale-prefix".toByteArray())
        downloader.metadataFile(updatesDir, 11).writeText(
            """{"versionCode":11,"versionName":"1.1.0","url":"$targetUrl","expectedSha256":"$expectedSha","etag":"\"old\"","totalBytes":999}""",
        )

        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "application/vnd.android.package-archive")
                .addHeader("ETag", "\"new\"")
                .setBody(Buffer().write(fullPayload)),
        )

        val outcome = downloader.download(
            updatesDir = updatesDir,
            target = ApkDownloadTarget("1.1.0", 11, targetUrl, expectedSha),
            currentInstalledVersionCode = 10,
            requireHttps = false,
            verifyApk = { _, _ -> ApkVerificationResult(ok = true) },
            onEvent = {},
        )
        assertTrue(outcome is ApkDownloadOutcome.Completed)
        assertArrayEquals(fullPayload, (outcome as ApkDownloadOutcome.Completed).file.readBytes())
    }

    @Test
    fun handles416AlreadyCompleteAndDeletesOnSha256Mismatch() = runTest {
        val payload = "complete-apk-bytes".toByteArray()
        val goodSha = sha256Of(payload)
        val badSha = "f".repeat(64)
        val targetUrl = server.url("/apk").toString()

        downloader.partialApkFile(updatesDir, 12).writeBytes(payload)
        downloader.metadataFile(updatesDir, 12).writeText(
            """{"versionCode":12,"versionName":"1.2.0","url":"$targetUrl","expectedSha256":"$goodSha","etag":"\"v12\"","totalBytes":${payload.size}}""",
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(416)
                .addHeader("Content-Range", "bytes */${payload.size}"),
        )
        val ok = downloader.download(
            updatesDir = updatesDir,
            target = ApkDownloadTarget("1.2.0", 12, targetUrl, goodSha),
            currentInstalledVersionCode = 11,
            requireHttps = false,
            verifyApk = { _, _ -> ApkVerificationResult(ok = true) },
            onEvent = {},
        )
        assertTrue(ok is ApkDownloadOutcome.Completed)

        // SHA-256 mismatch deletes temp files and fails non-resumably
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "application/vnd.android.package-archive")
                .setBody(Buffer().write(payload)),
        )
        val failed = downloader.download(
            updatesDir = updatesDir,
            target = ApkDownloadTarget("1.3.0", 13, targetUrl, badSha),
            currentInstalledVersionCode = 12,
            requireHttps = false,
            verifyApk = { _, _ -> ApkVerificationResult(ok = true) },
            onEvent = {},
        )
        assertTrue(failed is ApkDownloadOutcome.Failed)
        val err = failed as ApkDownloadOutcome.Failed
        assertEquals("SHA256_MISMATCH", err.code)
        assertFalse(err.canResume)
        assertFalse(downloader.partialApkFile(updatesDir, 13).exists())
        assertFalse(downloader.finalApkFile(updatesDir, 13).exists())
    }

    @Test
    fun restartsFromZeroOnInvalid206ContentRange() = runTest {
        val fullPayload = "0123456789abcdef".toByteArray()
        val expectedSha = sha256Of(fullPayload)
        val targetUrl = server.url("/apk").toString()

        downloader.partialApkFile(updatesDir, 14).writeBytes("01234".toByteArray())
        downloader.metadataFile(updatesDir, 14).writeText(
            """{"versionCode":14,"versionName":"1.4.0","url":"$targetUrl","expectedSha256":"$expectedSha","etag":"\"v14\"","totalBytes":16}""",
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(206)
                .addHeader("Content-Range", "bytes 2-15/16")
                .setBody("23456789abcdef"),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("ETag", "\"v14\"")
                .setBody(Buffer().write(fullPayload)),
        )
        val outcome = downloader.download(
            updatesDir = updatesDir,
            target = ApkDownloadTarget("1.4.0", 14, targetUrl, expectedSha),
            currentInstalledVersionCode = 13,
            requireHttps = false,
            verifyApk = { _, _ -> ApkVerificationResult(ok = true) },
            onEvent = {},
        )
        assertTrue(outcome is ApkDownloadOutcome.Completed)
        assertArrayEquals(fullPayload, (outcome as ApkDownloadOutcome.Completed).file.readBytes())
        assertEquals(2, server.requestCount)
    }

    @Test
    fun rejectsHtmlResponseAndCleansStaleVersions() = runTest {
        val oldApk = downloader.finalApkFile(updatesDir, 5).apply { writeBytes("old".toByteArray()) }
        val targetUrl = server.url("/apk").toString()
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .addHeader("Content-Type", "text/html; charset=utf-8")
                .setBody("<html>error</html>"),
        )
        val outcome = downloader.download(
            updatesDir = updatesDir,
            target = ApkDownloadTarget("1.5.0", 15, targetUrl),
            currentInstalledVersionCode = 10,
            requireHttps = false,
            verifyApk = { _, _ -> ApkVerificationResult(ok = true) },
            onEvent = {},
        )
        assertFalse(oldApk.exists())
        assertTrue(outcome is ApkDownloadOutcome.Failed)
        assertEquals("INVALID_CONTENT_TYPE", (outcome as ApkDownloadOutcome.Failed).code)
    }
}
