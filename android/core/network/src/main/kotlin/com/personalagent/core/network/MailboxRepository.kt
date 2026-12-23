package com.personalagent.core.network

import com.personalagent.core.model.ConfirmComposeEmailDraftRequest
import com.personalagent.core.model.ConfirmOrganizeEmailDraftRequest
import com.personalagent.core.model.CreateMailboxRequest
import com.personalagent.core.model.EmailDraftMutationResponse
import com.personalagent.core.model.MailboxListResponse
import com.personalagent.core.model.MailboxMutationResponse
import com.personalagent.core.model.MailboxVerifyResult
import com.personalagent.core.model.TestMailboxDraftRequest
import com.personalagent.core.model.UpdateMailboxRequest
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.PATCH
import retrofit2.http.POST
import retrofit2.http.Path
import javax.inject.Inject
import javax.inject.Singleton

interface MailboxApi {
    @GET("v1/profile/mailboxes")
    suspend fun listMailboxes(): MailboxListResponse

    @POST("v1/profile/mailboxes")
    suspend fun createMailbox(@Body body: CreateMailboxRequest): MailboxMutationResponse

    @POST("v1/profile/mailboxes/test")
    suspend fun testMailboxDraft(@Body body: TestMailboxDraftRequest): MailboxVerifyResult

    @PATCH("v1/profile/mailboxes/{id}")
    suspend fun updateMailbox(
        @Path("id") id: String,
        @Body body: UpdateMailboxRequest,
    ): MailboxMutationResponse

    @DELETE("v1/profile/mailboxes/{id}")
    suspend fun deleteMailbox(@Path("id") id: String): Response<Unit>

    @POST("v1/profile/mailboxes/{id}/test")
    suspend fun testSavedMailbox(@Path("id") id: String): MailboxMutationResponse

    @POST("v1/conversations/{conversationId}/email-drafts/{draftId}/confirm")
    suspend fun confirmComposeDraft(
        @Path("conversationId") conversationId: String,
        @Path("draftId") draftId: String,
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: ConfirmComposeEmailDraftRequest,
    ): EmailDraftMutationResponse

    @POST("v1/conversations/{conversationId}/email-drafts/{draftId}/confirm")
    suspend fun confirmOrganizeDraft(
        @Path("conversationId") conversationId: String,
        @Path("draftId") draftId: String,
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body body: ConfirmOrganizeEmailDraftRequest,
    ): EmailDraftMutationResponse

    @POST("v1/conversations/{conversationId}/email-drafts/{draftId}/cancel")
    suspend fun cancelDraft(
        @Path("conversationId") conversationId: String,
        @Path("draftId") draftId: String,
    ): EmailDraftMutationResponse
}

@Singleton
class MailboxRepository @Inject constructor(
    private val api: MailboxApi,
    private val idempotencyKeyGenerator: IdempotencyKeyGenerator,
) {
    suspend fun listMailboxes(): Result<MailboxListResponse> = runCatching {
        api.listMailboxes()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载邮箱列表，请重试。") }

    suspend fun createMailbox(request: CreateMailboxRequest): Result<MailboxMutationResponse> = runCatching {
        api.createMailbox(request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "添加邮箱失败，请检查服务器和授权码。") }

    suspend fun testMailboxDraft(request: TestMailboxDraftRequest): Result<MailboxVerifyResult> = runCatching {
        api.testMailboxDraft(request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "连接测试失败，请检查配置。") }

    suspend fun updateMailbox(id: String, request: UpdateMailboxRequest): Result<MailboxMutationResponse> = runCatching {
        api.updateMailbox(id, request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "保存邮箱修改失败，请重试。") }

    suspend fun deleteMailbox(id: String): Result<Unit> = runCatching {
        val response = api.deleteMailbox(id)
        if (!response.isSuccessful) {
            throw ApiErrorParser.parseHttpError(
                status = response.code(),
                rawBody = runCatching { response.errorBody()?.string() }.getOrNull(),
                headers = response.headers(),
                fallbackMessage = "移除邮箱失败，请重试。",
            )
        }
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "移除邮箱失败，请重试。") }

    suspend fun testSavedMailbox(id: String): Result<MailboxMutationResponse> = runCatching {
        api.testSavedMailbox(id)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "测试连接失败，请重试。") }

    suspend fun confirmComposeDraft(
        conversationId: String,
        draftId: String,
        request: ConfirmComposeEmailDraftRequest,
        idempotencyKey: String = idempotencyKeyGenerator.next(),
    ): Result<EmailDraftMutationResponse> = runCatching {
        api.confirmComposeDraft(conversationId, draftId, idempotencyKey, request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "发送邮件失败，请重试。") }

    suspend fun confirmOrganizeDraft(
        conversationId: String,
        draftId: String,
        selectedUids: List<Long>,
        idempotencyKey: String = idempotencyKeyGenerator.next(),
    ): Result<EmailDraftMutationResponse> = runCatching {
        api.confirmOrganizeDraft(
            conversationId,
            draftId,
            idempotencyKey,
            ConfirmOrganizeEmailDraftRequest(selectedUids = selectedUids),
        )
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "执行邮箱整理失败，请重试。") }

    suspend fun cancelDraft(
        conversationId: String,
        draftId: String,
    ): Result<EmailDraftMutationResponse> = runCatching {
        api.cancelDraft(conversationId, draftId)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "取消操作失败，请重试。") }
}
