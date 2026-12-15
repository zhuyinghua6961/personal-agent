package com.personalagent.core.storage

import com.personalagent.core.model.ConversationSummary
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Reserved local cache boundary. Phase 2-5 uses an in-memory/no-op implementation;
 * Phase 6 can back this with Room without changing upper layers.
 */
interface ConversationCache {
    suspend fun readSummaries(): List<ConversationSummary>
    suspend fun saveSummaries(items: List<ConversationSummary>)
    suspend fun clear()
}

@Singleton
class NoOpConversationCache @Inject constructor() : ConversationCache {
    override suspend fun readSummaries(): List<ConversationSummary> = emptyList()
    override suspend fun saveSummaries(items: List<ConversationSummary>) = Unit
    override suspend fun clear() = Unit
}
