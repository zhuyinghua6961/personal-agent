package com.personalagent.core.network

import com.personalagent.core.model.AnnouncementPage
import com.personalagent.core.model.AnnouncementReadResponse
import com.personalagent.core.model.BillDetail
import com.personalagent.core.model.BillingCapabilities
import com.personalagent.core.model.CreateShareRequest
import com.personalagent.core.model.DeleteQqBindingRequest
import com.personalagent.core.model.DraftScheduledTaskRequest
import com.personalagent.core.model.DraftScheduledTaskResponse
import com.personalagent.core.model.LedgerPage
import com.personalagent.core.model.PatchUserPreferencesRequest
import com.personalagent.core.model.PutQqBindingRequest
import com.personalagent.core.model.QqSessionHistory
import com.personalagent.core.model.QqSessionListResponse
import com.personalagent.core.model.QqSettingsState
import com.personalagent.core.model.RedeemCodeRequest
import com.personalagent.core.model.RedeemReceipt
import com.personalagent.core.model.SaveScheduledTaskRequest
import com.personalagent.core.model.SchedulePreviewResponse
import com.personalagent.core.model.ScheduledTaskListResponse
import com.personalagent.core.model.ScheduledTaskRunListResponse
import com.personalagent.core.model.ShareCapabilities
import com.personalagent.core.model.ShareListResponse
import com.personalagent.core.model.SharePreviewRequest
import com.personalagent.core.model.SharePreviewResponse
import com.personalagent.core.model.ShareRecord
import com.personalagent.core.model.SkillActionRequest
import com.personalagent.core.model.SkillMarketCatalog
import com.personalagent.core.model.TaskSchedule
import com.personalagent.core.model.TurnBillingReport
import com.personalagent.core.model.UpdateNicknameRequest
import com.personalagent.core.model.UsageReport
import com.personalagent.core.model.UserPreferences
import com.personalagent.core.model.UserProfile
import com.personalagent.core.model.WalletSnapshot
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.HTTP
import retrofit2.http.Header
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.PUT
import retrofit2.http.Path
import retrofit2.http.Query

interface BillingApi {
    @GET("v1/billing/capabilities")
    suspend fun getCapabilities(): BillingCapabilities

    @GET("v1/billing/wallet")
    suspend fun getWallet(): WalletSnapshot

    @GET("v1/billing/ledger")
    suspend fun getLedger(@Query("cursor") cursor: String? = null): LedgerPage

    @POST("v1/billing/redeem")
    suspend fun redeem(@Body body: RedeemCodeRequest): RedeemReceipt

    @GET("v1/billing/usage")
    suspend fun getUsage(
        @Query("timezone") timezone: String,
        @Query("from") from: String? = null,
        @Query("to") to: String? = null,
        @Query("channel") channel: String? = null,
        @Query("model") model: String? = null,
        @Query("state") state: String? = null,
        @Query("cursor") cursor: String? = null,
    ): UsageReport

    @GET("v1/billing/usage/{id}")
    suspend fun getBillDetail(@Path("id") id: String): BillDetail

    @GET("v1/conversations/{conversationId}/turns/{turnId}/billing")
    suspend fun getTurnBilling(
        @Path("conversationId") conversationId: String,
        @Path("turnId") turnId: String,
    ): TurnBillingReport
}

interface SharingApi {
    @GET("v1/conversation-share-capabilities")
    suspend fun getCapabilities(): ShareCapabilities

    @POST("v1/conversations/{conversationId}/shares/preview")
    suspend fun previewShare(
        @Path("conversationId") conversationId: String,
        @Body body: SharePreviewRequest,
    ): SharePreviewResponse

    @POST("v1/conversations/{conversationId}/shares")
    suspend fun createShare(
        @Path("conversationId") conversationId: String,
        @Body body: CreateShareRequest,
    ): ShareRecord

    @GET("v1/conversations/{conversationId}/shares")
    suspend fun listShares(
        @Path("conversationId") conversationId: String,
        @Query("cursor") cursor: String? = null,
    ): ShareListResponse

    @DELETE("v1/conversations/{conversationId}/shares/{shareId}")
    suspend fun revokeShare(
        @Path("conversationId") conversationId: String,
        @Path("shareId") shareId: String,
    ): Response<Unit>
}

interface SkillMarketApi {
    @GET("v1/skill-market")
    suspend fun getCatalog(): SkillMarketCatalog

    @PATCH("v1/skills/{id}")
    suspend fun changeSkill(
        @Path("id") id: String,
        @Body body: SkillActionRequest,
    ): Response<Unit>

    @DELETE("v1/skills/{id}")
    suspend fun removeSkill(@Path("id") id: String): Response<Unit>
}

interface ScheduledTasksApi {
    @GET("v1/scheduled-tasks")
    suspend fun listTasks(): ScheduledTaskListResponse

    @POST("v1/scheduled-tasks")
    suspend fun createTask(
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: SaveScheduledTaskRequest,
    ): Response<Unit>

    @POST("v1/conversations/{conversationId}/scheduled-tasks")
    suspend fun createConversationTask(
        @Path("conversationId") conversationId: String,
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: SaveScheduledTaskRequest,
    ): Response<Unit>

    @PATCH("v1/scheduled-tasks/{id}")
    suspend fun updateTask(
        @Path("id") id: String,
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: SaveScheduledTaskRequest,
    ): Response<Unit>

    @DELETE("v1/scheduled-tasks/{id}")
    suspend fun deleteTask(@Path("id") id: String): Response<Unit>

    @POST("v1/scheduled-tasks/draft")
    suspend fun draftTask(@Body body: DraftScheduledTaskRequest): DraftScheduledTaskResponse

    @POST("v1/scheduled-tasks/preview")
    suspend fun previewSchedule(@Body body: TaskSchedule): SchedulePreviewResponse

    @POST("v1/scheduled-tasks/{id}/pause")
    suspend fun pauseTask(
        @Path("id") id: String,
        @Header("Idempotency-Key") idempotencyKey: String,
    ): Response<Unit>

    @POST("v1/scheduled-tasks/{id}/resume")
    suspend fun resumeTask(
        @Path("id") id: String,
        @Header("Idempotency-Key") idempotencyKey: String,
    ): Response<Unit>

    @POST("v1/scheduled-tasks/{id}/runs")
    suspend fun runTaskNow(
        @Path("id") id: String,
        @Header("Idempotency-Key") idempotencyKey: String,
    ): Response<Unit>

    @GET("v1/scheduled-tasks/{id}/runs")
    suspend fun listRuns(
        @Path("id") id: String,
        @Query("before") before: String? = null,
    ): ScheduledTaskRunListResponse

    @POST("v1/scheduled-tasks/{id}/runs/{runId}/cancel")
    suspend fun cancelRun(
        @Path("id") id: String,
        @Path("runId") runId: String,
        @Header("Idempotency-Key") idempotencyKey: String,
    ): Response<Unit>

    @POST("v1/scheduled-tasks/{id}/runs/{runId}/retry")
    suspend fun retryRun(
        @Path("id") id: String,
        @Path("runId") runId: String,
        @Header("Idempotency-Key") idempotencyKey: String,
    ): Response<Unit>

    @POST("v1/scheduled-tasks/{id}/runs/{runId}/redeliver")
    suspend fun redeliverRun(
        @Path("id") id: String,
        @Path("runId") runId: String,
        @Header("Idempotency-Key") idempotencyKey: String,
    ): Response<Unit>
}

interface ProfileAndImApi {
    @GET("v1/profile")
    suspend fun getProfile(): UserProfile

    @PATCH("v1/profile")
    suspend fun updateNickname(@Body body: UpdateNicknameRequest): UserProfile

    @GET("v1/profile/preferences")
    suspend fun getPreferences(): UserPreferences

    @PATCH("v1/profile/preferences")
    suspend fun patchPreferences(@Body body: PatchUserPreferencesRequest): UserPreferences

    @GET("v1/profile/im/qq")
    suspend fun getQqSettings(): QqSettingsState

    @PUT("v1/profile/im/qq")
    suspend fun putQqBinding(@Body body: PutQqBindingRequest): QqSettingsState

    @HTTP(method = "DELETE", path = "v1/profile/im/qq", hasBody = true)
    suspend fun deleteQqBinding(@Body body: DeleteQqBindingRequest): QqSettingsState

    @GET("v1/profile/im/qq/sessions")
    suspend fun listQqSessions(@Query("after") after: String? = null): QqSessionListResponse

    @GET("v1/profile/im/qq/sessions/{sessionId}")
    suspend fun getQqSessionHistory(
        @Path("sessionId") sessionId: String,
        @Query("before") before: Long? = null,
    ): QqSessionHistory

    @GET("v1/announcements")
    suspend fun listAnnouncements(
        @Query("cursor") cursor: String? = null,
        @Query("limit") limit: Int? = null,
    ): AnnouncementPage

    @PUT("v1/announcements/{id}/read")
    suspend fun markAnnouncementRead(@Path("id") id: String): AnnouncementReadResponse
}
