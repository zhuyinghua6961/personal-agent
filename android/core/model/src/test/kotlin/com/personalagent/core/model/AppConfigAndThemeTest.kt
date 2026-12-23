package com.personalagent.core.model

import org.junit.Assert.assertEquals
import org.junit.Test

class AppConfigAndThemeTest {
    @Test
    fun normalizesOriginAndResolvesWebPaths() {
        val config = AppConfig("https://agent.example.com/  ", selfServiceEnabled = true, isDebug = false)
        assertEquals("https://agent.example.com", config.normalizedOrigin)
        assertEquals("https://agent.example.com/", config.retrofitBaseUrl)
        assertEquals("https://agent.example.com/admin/accounts", config.resolveWebUrl("/admin/accounts"))
        assertEquals("https://agent.example.com/admin/accounts", config.resolveWebUrl("admin/accounts"))
    }

    @Test
    fun parsesThemePreferenceWithSafeFallback() {
        assertEquals(ThemePreference.LIGHT, ThemePreference.fromStorage("light"))
        assertEquals(ThemePreference.DARK, ThemePreference.fromStorage("dark"))
        assertEquals(ThemePreference.SYSTEM, ThemePreference.fromStorage("system"))
        assertEquals(ThemePreference.SYSTEM, ThemePreference.fromStorage(null))
        assertEquals(ThemePreference.SYSTEM, ThemePreference.fromStorage("unknown"))
    }

    @Test
    fun recognizesAllBusinessSseEventsPlusError() {
        val expected = listOf(
            "conversation.created",
            "conversation.updated",
            "project.updated",
            "conversation.task_result_added",
            "conversation.result_read",
            "conversation.files.changed",
            "turn.queued",
            "turn.started",
            "turn.skill",
            "turn.context",
            "turn.step",
            "turn.agent",
            "turn.agent.confirmation",
            "turn.agent.inputs",
            "turn.agent.instruction",
            "message.delta",
            "message.answer_replaced",
            "message.web",
            "message.attachment_removed",
            "message.follow_up_questions",
            "email.draft.updated",
            "turn.completed",
            "turn.failed",
            "billing.updated",
            "error",
        )
        assertEquals(expected.size, SseEventType.entries.size)
        for (wire in expected) {
            assertEquals(wire, SseEventType.fromWireName(wire)?.wireName)
        }
    }
}
