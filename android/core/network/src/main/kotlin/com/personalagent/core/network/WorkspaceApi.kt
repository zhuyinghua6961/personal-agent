package com.personalagent.core.network

import com.personalagent.core.model.AgentActivityPage
import com.personalagent.core.model.AgentListPage
import com.personalagent.core.model.AnnouncementPage
import com.personalagent.core.model.ConversationDetail
import com.personalagent.core.model.ConversationListSnapshot
import com.personalagent.core.model.EnqueueTurnRequest
import com.personalagent.core.model.EnqueueTurnResponse
import com.personalagent.core.model.ModelsResponse
import com.personalagent.core.model.SkillsResponse
import com.personalagent.core.model.SubmitAgentInstructionRequest
import com.personalagent.core.model.SubmitAgentInstructionResponse
import com.personalagent.core.model.TitleSuggestionResponse
import com.personalagent.core.model.UpdateConversationRequest
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

interface WorkspaceApi {
    @GET("v1/conversations")
    suspend fun listConversations(): ConversationListSnapshot

    @GET("v1/conversations/{id}")
    suspend fun conversationDetail(@Path("id") id: String): ConversationDetail

    @GET("v1/conversations/{id}/agents")
    suspend fun listAgentSessions(
        @Path("id") id: String,
        @Query("limit") limit: Int? = null,
        @Query("before") before: String? = null,
    ): AgentListPage

    @GET("v1/conversations/{id}/agents/{agentId}")
    suspend fun getAgentSession(
        @Path("id") id: String,
        @Path("agentId") agentId: String,
        @Query("limit") limit: Int? = null,
        @Query("before") before: String? = null,
        @Query("at") at: String? = null,
    ): AgentActivityPage

    @POST("v1/conversations/{id}/turns/{turnId}/instructions")
    suspend fun submitAgentInstruction(
        @Path("id") conversationId: String,
        @Path("turnId") turnId: String,
        @Body body: SubmitAgentInstructionRequest,
    ): SubmitAgentInstructionResponse

    @POST("v1/conversations")
    suspend fun createConversation(
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: EnqueueTurnRequest,
    ): EnqueueTurnResponse

    @POST("v1/conversations/{id}/turns")
    suspend fun enqueueTurn(
        @Path("id") id: String,
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: EnqueueTurnRequest,
    ): EnqueueTurnResponse

    @POST("v1/conversations/{id}/turns/{turnId}/cancel")
    suspend fun cancelTurn(
        @Path("id") conversationId: String,
        @Path("turnId") turnId: String,
    ): Response<Unit>

    @POST("v1/conversations/{id}/results/{messageId}/read")
    suspend fun markResultRead(
        @Path("id") conversationId: String,
        @Path("messageId") messageId: String,
    ): Response<Unit>

    @PATCH("v1/conversations/{id}")
    suspend fun updateConversation(
        @Path("id") conversationId: String,
        @Body body: UpdateConversationRequest,
    ): Response<Unit>

    @POST("v1/conversations/{id}/title-suggestion")
    suspend fun suggestTitle(@Path("id") conversationId: String): TitleSuggestionResponse

    @GET("v1/models")
    suspend fun listModels(): ModelsResponse

    @GET("v1/skills")
    suspend fun listSkills(): SkillsResponse

    @POST("v1/skill-drafts/{turnId}/save")
    suspend fun saveSkillDraft(@Path("turnId") turnId: String): Response<Unit>

    @GET("v1/announcements")
    suspend fun listAnnouncements(
        @Query("cursor") cursor: String? = null,
        @Query("limit") limit: Int? = null,
    ): AnnouncementPage
}
