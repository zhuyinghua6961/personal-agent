package com.personalagent.core.model

import java.net.URI
import java.net.URLDecoder

sealed interface AppDeepLink {
    data class Conversation(val conversationId: String) : AppDeepLink
    data class DocumentTarget(val location: DocumentLocation) : AppDeepLink
}

object DeepLinkParser {
    private val UUID_REGEX = Regex("^[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}$", RegexOption.IGNORE_CASE)

    fun parse(rawUrl: String?): AppDeepLink? {
        if (rawUrl.isNullOrBlank()) return null
        DocumentLocationParser.parseUrl(rawUrl)?.let { loc ->
            return AppDeepLink.DocumentTarget(loc)
        }
        val query = runCatching {
            val trimmed = rawUrl.trim()
            val uri = if (trimmed.startsWith("/")) URI("https://local.invalid$trimmed") else URI(trimmed)
            uri.rawQuery
        }.getOrNull() ?: return null

        val conversationId = query.split('&')
            .asSequence()
            .mapNotNull { pair ->
                val idx = pair.indexOf('=')
                if (idx <= 0) return@mapNotNull null
                val k = runCatching { URLDecoder.decode(pair.substring(0, idx), "UTF-8") }.getOrDefault("")
                if (k != "conversation") return@mapNotNull null
                runCatching { URLDecoder.decode(pair.substring(idx + 1), "UTF-8") }.getOrDefault("")
            }
            .firstOrNull()
            .orEmpty()

        return if (UUID_REGEX.matches(conversationId)) {
            AppDeepLink.Conversation(conversationId)
        } else {
            null
        }
    }
}
