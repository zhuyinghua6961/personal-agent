package com.personalagent.core.network

import com.personalagent.core.model.ConfirmComposeEmailDraftRequest
import com.personalagent.core.model.CreateMailboxRequest
import com.personalagent.core.model.UpdateMailboxRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

class MailboxRepositoryTest {
    private lateinit var server: MockWebServer
    private lateinit var repo: MailboxRepository
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val origin = server.url("/").toString().trimEnd('/')
        val retrofit = Retrofit.Builder()
            .baseUrl("$origin/")
            .client(OkHttpClient.Builder().build())
            .addConverterFactory(json.asConverterFactory("application/json; charset=utf-8".toMediaType()))
            .build()
        repo = MailboxRepository(
            api = retrofit.create(MailboxApi::class.java),
            idempotencyKeyGenerator = IdempotencyKeyGenerator(),
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun listsCreatesUpdatesAndDeletesMailboxesWithWireContract() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"mailboxes":[{"id":"mb-1","label":"工作邮箱","email":"work@example.com","provider":"qq","imapHost":"imap.qq.com","imapPort":993,"imapEncryption":"tls","smtpHost":"smtp.qq.com","smtpPort":465,"smtpEncryption":"tls","username":"work@example.com","hasSecret":true,"isDefault":true,"enabled":true,"lastVerifyStatus":"verified","revision":1}],"presets":[{"id":"qq","name":"QQ 邮箱","imapHost":"imap.qq.com","imapPort":993,"imapEncryption":"tls","smtpHost":"smtp.qq.com","smtpPort":465,"smtpEncryption":"tls","authHint":"请使用授权码"}]}""",
            ),
        )
        val listed = repo.listMailboxes().getOrThrow()
        assertEquals(1, listed.mailboxes.size)
        assertEquals("qq", listed.presets.first().id)
        assertEquals("/v1/profile/mailboxes", server.takeRequest().path)

        server.enqueue(
            MockResponse().setResponseCode(201).setBody(
                """{"mailbox":{"id":"mb-2","label":"个人邮箱","email":"me@163.com","provider":"163","imapHost":"imap.163.com","imapPort":993,"imapEncryption":"tls","smtpHost":"smtp.163.com","smtpPort":465,"smtpEncryption":"tls","username":"me@163.com","hasSecret":true,"isDefault":false,"enabled":true,"lastVerifyStatus":"verified","revision":1},"verify":{"ok":true,"imapOk":true,"smtpOk":true}}""",
            ),
        )
        val created = repo.createMailbox(
            CreateMailboxRequest(
                label = "个人邮箱",
                email = "me@163.com",
                provider = "163",
                imapHost = "imap.163.com",
                imapPort = 993,
                imapEncryption = "tls",
                smtpHost = "smtp.163.com",
                smtpPort = 465,
                smtpEncryption = "tls",
                username = "me@163.com",
                password = "secret",
                isDefault = false,
                enabled = true,
            ),
        ).getOrThrow()
        assertEquals("mb-2", created.mailbox.id)
        val createReq = server.takeRequest()
        assertEquals("POST", createReq.method)
        assertEquals("/v1/profile/mailboxes", createReq.path)
        val createBody = json.parseToJsonElement(createReq.body.readUtf8()).jsonObject
        assertEquals("false", createBody["isDefault"]?.jsonPrimitive?.content)

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"mailbox":{"id":"mb-2","label":"个人邮箱","email":"me@163.com","provider":"163","enabled":false,"isDefault":false,"revision":2}}""",
            ),
        )
        val updated = repo.updateMailbox("mb-2", UpdateMailboxRequest(revision = 1L, enabled = false)).getOrThrow()
        assertFalse(updated.mailbox.enabled)
        val patchReq = server.takeRequest()
        assertEquals("PATCH", patchReq.method)
        assertEquals("/v1/profile/mailboxes/mb-2", patchReq.path)
        val patchBody = json.parseToJsonElement(patchReq.body.readUtf8()).jsonObject
        assertEquals("false", patchBody["enabled"]?.jsonPrimitive?.content)

        server.enqueue(MockResponse().setResponseCode(204))
        repo.deleteMailbox("mb-2").getOrThrow()
        val delReq = server.takeRequest()
        assertEquals("DELETE", delReq.method)
        assertEquals("/v1/profile/mailboxes/mb-2", delReq.path)
    }

    @Test
    fun confirmsAndCancelsEmailDraftsWithIdempotencyKeyAndExplicitEmptyLists() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"draft":{"draftId":"dr-1","conversationId":"c-1","kind":"compose","status":"executed"}}""",
            ),
        )
        val confirmed = repo.confirmComposeDraft(
            conversationId = "c-1",
            draftId = "dr-1",
            request = ConfirmComposeEmailDraftRequest(
                mailboxId = "mb-1",
                to = listOf("alice@example.com"),
                cc = emptyList(),
                bcc = emptyList(),
                subject = "周报",
                body = "正文",
                attachmentIds = emptyList(),
            ),
            idempotencyKey = "idem-compose-1",
        ).getOrThrow()
        assertEquals("executed", confirmed.draft.status)
        val confirmReq = server.takeRequest()
        assertEquals("POST", confirmReq.method)
        assertEquals("/v1/conversations/c-1/email-drafts/dr-1/confirm", confirmReq.path)
        assertEquals("idem-compose-1", confirmReq.getHeader("Idempotency-Key"))
        val confirmBody = json.parseToJsonElement(confirmReq.body.readUtf8()).jsonObject
        assertTrue(confirmBody.containsKey("cc"))
        assertEquals(0, confirmBody["cc"]?.jsonArray?.size)
        assertTrue(confirmBody.containsKey("attachmentIds"))
        assertEquals(0, confirmBody["attachmentIds"]?.jsonArray?.size)

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"draft":{"draftId":"dr-2","conversationId":"c-1","kind":"organize","status":"executed"}}""",
            ),
        )
        val organized = repo.confirmOrganizeDraft(
            conversationId = "c-1",
            draftId = "dr-2",
            selectedUids = listOf(101L, 102L),
            idempotencyKey = "idem-org-1",
        ).getOrThrow()
        assertEquals("executed", organized.draft.status)
        val orgReq = server.takeRequest()
        assertEquals("/v1/conversations/c-1/email-drafts/dr-2/confirm", orgReq.path)
        assertEquals("idem-org-1", orgReq.getHeader("Idempotency-Key"))

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"draft":{"draftId":"dr-2","conversationId":"c-1","kind":"organize","status":"cancelled"}}""",
            ),
        )
        val cancelled = repo.cancelDraft("c-1", "dr-2").getOrThrow()
        assertEquals("cancelled", cancelled.draft.status)
        assertEquals("/v1/conversations/c-1/email-drafts/dr-2/cancel", server.takeRequest().path)
    }
}
