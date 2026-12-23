package com.personalagent.core.model

import kotlinx.serialization.Serializable

@Serializable
data class CloudProject(
    val id: String,
    val name: String,
    val instructions: String,
    val archived: Boolean,
    val revision: Long,
)

@Serializable
data class ProjectSource(
    val projectId: String,
    val memoryId: String? = null,
    val conversationId: String? = null,
    val messageId: String? = null,
)

@Serializable
data class ProjectMemory(
    val id: String,
    val content: String,
    val conversationId: String? = null,
    val messageId: String? = null,
    val inactive: Boolean,
    val revision: Long,
)

@Serializable
data class ProjectMemories(val items: List<ProjectMemory> = emptyList())

@Serializable
data class ProjectSearchHit(
    val type: String,
    val conversationId: String,
    val conversationTitle: String,
    val projectName: String? = null,
    val snippet: String,
    val messageId: String? = null,
)

@Serializable
data class ProjectSearchPage(
    val items: List<ProjectSearchHit> = emptyList(),
    val nextCursor: String? = null,
)
