package com.personalagent.core.model

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MailboxModelsTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun decodesMailboxListAndLockedSkill() {
        val raw = """
            {
              "mailboxes": [
                {
                  "id": "mb-1",
                  "label": "工作邮箱",
                  "email": "me@company.com",
                  "provider": "exmail",
                  "imapHost": "imap.exmail.qq.com",
                  "imapPort": 993,
                  "imapEncryption": "tls",
                  "smtpHost": "smtp.exmail.qq.com",
                  "smtpPort": 465,
                  "smtpEncryption": "tls",
                  "username": "me@company.com",
                  "hasSecret": true,
                  "isDefault": true,
                  "enabled": true,
                  "lastVerifyStatus": "verified",
                  "revision": 2
                }
              ],
              "presets": [
                {
                  "id": "qq",
                  "name": "QQ 邮箱",
                  "imapHost": "imap.qq.com",
                  "imapPort": 993,
                  "imapEncryption": "tls",
                  "smtpHost": "smtp.qq.com",
                  "smtpPort": 465,
                  "smtpEncryption": "tls"
                }
              ]
            }
        """.trimIndent()
        val parsed = json.decodeFromString<MailboxListResponse>(raw)
        assertEquals(1, parsed.mailboxes.size)
        assertEquals("工作邮箱", parsed.mailboxes[0].label)
        assertTrue(parsed.mailboxes[0].isDefault)
        assertEquals(1, parsed.presets.size)

        val lockedSkill = json.decodeFromString<MarketSkill>(
            """{"id":"email-management","name":"邮箱管理","locked":true,"state":"enabled","source":"builtin"}""",
        )
        assertTrue(lockedSkill.locked)
        assertEquals("enabled", lockedSkill.state)
    }

    @Test
    fun reducesEmailDraftUpdatedEventIntoDetailMessages() {
        val initialDraftJson = """
            {
              "draftId": "draft-1",
              "conversationId": "conv-1",
              "kind": "compose",
              "status": "pending",
              "mailboxId": "mb-1",
              "draft": {
                "mode": "compose",
                "mailboxId": "mb-1",
                "fromEmail": "me@company.com",
                "to": ["boss@company.com"],
                "subject": "周报",
                "body": "本周工作总结"
              }
            }
        """.trimIndent()
        val initialDraft = json.decodeFromString<EmailActionDraft>(initialDraftJson)
        val compose = initialDraft.effectiveCompose()
        assertNotNull(compose)
        assertEquals("周报", compose?.subject)

        val detail = ConversationDetail(
            conversation = ConversationSummary(id = "conv-1", title = "邮箱", updatedAt = "2026-12-23T00:00:00Z"),
            messages = listOf(
                Message(
                    id = "m-1",
                    turnId = "t-1",
                    role = "assistant",
                    content = "已生成邮件草稿卡片",
                    status = "completed",
                    skill = SkillRun(id = "email-management", name = "邮箱管理", status = "completed", emailDraft = initialDraft),
                ),
            ),
            lastEventId = "10",
        )

        val updatedEventRaw = """
            {
              "conversationId": "conv-1",
              "turnId": "t-1",
              "draft": {
                "draftId": "draft-1",
                "conversationId": "conv-1",
                "kind": "compose",
                "status": "executed",
                "mailboxId": "mb-1",
                "draft": {"mode":"compose","mailboxId":"mb-1","to":["boss@company.com"],"subject":"周报","body":"本周工作总结"},
                "final": {"mode":"compose","mailboxId":"mb-1","to":["edited@company.com"],"subject":"修改后周报","body":"修改后正文"}
              }
            }
        """.trimIndent()
        val parsed = ConversationSyncReducer.parse(SseEventType.EMAIL_DRAFT_UPDATED, updatedEventRaw)
        assertNotNull(parsed)
        val next = ConversationSyncReducer.applyToDetail(detail, "11", parsed!!)
        val updatedDraft = next?.messages?.first()?.skill?.emailDraft
        assertEquals("executed", updatedDraft?.status)
        assertEquals("修改后周报", updatedDraft?.effectiveCompose()?.subject)
        assertEquals(listOf("edited@company.com"), updatedDraft?.effectiveCompose()?.to)
    }
}
