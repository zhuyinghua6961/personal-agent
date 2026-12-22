package com.personalagent.core.network

import com.personalagent.core.model.AnnouncementPage
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.AppConfig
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
import com.personalagent.core.model.ScheduledTask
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import okio.source
import java.io.IOException
import java.io.InputStream
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private fun retrofit2.Response<Unit>.requireSuccess(fallbackMessage: String) {
    if (!isSuccessful) {
        throw ApiErrorParser.parseHttpError(
            status = code(),
            rawBody = runCatching { errorBody()?.string() }.getOrNull(),
            headers = headers(),
            fallbackMessage = fallbackMessage,
        )
    }
}

@Singleton
class BillingRepository @Inject constructor(
    private val api: BillingApi,
) {
    suspend fun getCapabilities(): Result<BillingCapabilities> = runCatching {
        api.getCapabilities()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取计费能力。") }

    suspend fun getWallet(): Result<WalletSnapshot> = runCatching {
        api.getWallet()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载钱包，请重试。") }

    suspend fun getLedger(cursor: String? = null): Result<LedgerPage> = runCatching {
        api.getLedger(cursor)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载余额流水，请重试。") }

    suspend fun redeem(code: String): Result<RedeemReceipt> = runCatching {
        api.redeem(RedeemCodeRequest(code = code))
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "兑换失败，请重试。") }

    suspend fun getUsage(
        timezone: String,
        from: String? = null,
        to: String? = null,
        channel: String? = null,
        model: String? = null,
        state: String? = null,
        cursor: String? = null,
    ): Result<UsageReport> = runCatching {
        api.getUsage(
            timezone = timezone,
            from = from?.takeIf { it.isNotBlank() },
            to = to?.takeIf { it.isNotBlank() },
            channel = channel?.takeIf { it.isNotBlank() },
            model = model?.takeIf { it.isNotBlank() },
            state = state?.takeIf { it.isNotBlank() },
            cursor = cursor?.takeIf { it.isNotBlank() },
        )
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "消耗记录加载失败。") }

    suspend fun getBillDetail(id: String): Result<BillDetail> = runCatching {
        api.getBillDetail(id)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "账单读取失败。") }

    suspend fun getTurnBilling(conversationId: String, turnId: String): Result<TurnBillingReport> = runCatching {
        api.getTurnBilling(conversationId, turnId)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "账单读取失败。") }
}

@Singleton
class SharingRepository @Inject constructor(
    private val api: SharingApi,
    private val idempotencyKeyGenerator: IdempotencyKeyGenerator,
) {
    fun nextIdempotencyKey(): String = idempotencyKeyGenerator.next()

    suspend fun getCapabilities(): Result<ShareCapabilities> = runCatching {
        api.getCapabilities()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载分享设置，请关闭后重试。") }

    suspend fun previewShare(
        conversationId: String,
        request: SharePreviewRequest,
    ): Result<SharePreviewResponse> = runCatching {
        api.previewShare(conversationId, request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法生成分享预览，请重试。") }

    suspend fun createShare(
        conversationId: String,
        request: CreateShareRequest,
    ): Result<ShareRecord> = runCatching {
        api.createShare(conversationId, request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "创建分享链接失败，请重试。") }

    suspend fun listShares(
        conversationId: String,
        cursor: String? = null,
    ): Result<ShareListResponse> = runCatching {
        api.listShares(conversationId, cursor)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载分享列表，请重试。") }

    suspend fun revokeShare(
        conversationId: String,
        shareId: String,
    ): Result<Unit> = runCatching {
        api.revokeShare(conversationId, shareId).requireSuccess("撤销分享失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "撤销分享失败，请重试。") }
}

@Singleton
class SkillMarketRepository @Inject constructor(
    private val api: SkillMarketApi,
) {
    suspend fun getCatalog(): Result<SkillMarketCatalog> = runCatching {
        api.getCatalog()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "暂时无法加载技能。") }

    suspend fun executeAction(skillId: String, action: String): Result<Unit> = runCatching {
        if (action == "remove") {
            api.removeSkill(skillId).requireSuccess("删除技能失败，请重试。")
        } else {
            api.changeSkill(skillId, SkillActionRequest(action)).requireSuccess("操作失败，请重试。")
        }
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "操作失败，请重试。") }
}

@Singleton
class ScheduledTasksRepository @Inject constructor(
    private val api: ScheduledTasksApi,
    private val idempotencyKeyGenerator: IdempotencyKeyGenerator,
) {
    fun nextKey(): String = idempotencyKeyGenerator.next()

    suspend fun listTasks(): Result<List<ScheduledTask>> = runCatching {
        api.listTasks().tasks
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载任务。") }

    suspend fun createTask(
        idempotencyKey: String,
        conversationId: String?,
        request: SaveScheduledTaskRequest,
    ): Result<Unit> = runCatching {
        val response = if (!conversationId.isNullOrBlank()) {
            api.createConversationTask(conversationId, idempotencyKey, request)
        } else {
            api.createTask(idempotencyKey, request)
        }
        response.requireSuccess("创建任务失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "创建任务失败，请重试。") }

    suspend fun updateTask(
        taskId: String,
        idempotencyKey: String,
        request: SaveScheduledTaskRequest,
    ): Result<Unit> = runCatching {
        api.updateTask(taskId, idempotencyKey, request).requireSuccess("更新任务失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "更新任务失败，请重试。") }

    suspend fun deleteTask(taskId: String): Result<Unit> = runCatching {
        val res = api.deleteTask(taskId)
        if (!res.isSuccessful) {
            val err = ApiErrorParser.parseHttpError(
                status = res.code(),
                rawBody = runCatching { res.errorBody()?.string() }.getOrNull(),
                headers = res.headers(),
                fallbackMessage = "删除失败，请重试。",
            )
            if (err.status == 404 && err.code == "SCHEDULED_TASK_NOT_FOUND") {
                return@runCatching
            }
            throw err
        }
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "删除失败，请重试。") }

    suspend fun draftTask(description: String, timeZone: String): Result<DraftScheduledTaskResponse> = runCatching {
        api.draftTask(DraftScheduledTaskRequest(description = description, timeZone = timeZone))
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "生成草稿失败，请重试。") }

    suspend fun previewSchedule(schedule: TaskSchedule): Result<List<String>> = runCatching {
        api.previewSchedule(schedule).times
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法预览执行时间。") }

    suspend fun pauseTask(taskId: String): Result<Unit> = runCatching {
        api.pauseTask(taskId, idempotencyKeyGenerator.next()).requireSuccess("暂停任务失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "暂停任务失败，请重试。") }

    suspend fun resumeTask(taskId: String): Result<Unit> = runCatching {
        api.resumeTask(taskId, idempotencyKeyGenerator.next()).requireSuccess("恢复任务失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "恢复任务失败，请重试。") }

    suspend fun runTaskNow(taskId: String): Result<Unit> = runCatching {
        api.runTaskNow(taskId, idempotencyKeyGenerator.next()).requireSuccess("触发运行失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "触发运行失败，请重试。") }

    suspend fun listRuns(taskId: String, before: String? = null): Result<ScheduledTaskRunListResponse> = runCatching {
        api.listRuns(taskId, before)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载运行历史。") }

    suspend fun cancelRun(taskId: String, runId: String): Result<Unit> = runCatching {
        api.cancelRun(taskId, runId, idempotencyKeyGenerator.next()).requireSuccess("取消运行失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "取消运行失败，请重试。") }

    suspend fun retryRun(taskId: String, runId: String): Result<Unit> = runCatching {
        api.retryRun(taskId, runId, idempotencyKeyGenerator.next()).requireSuccess("重跑失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "重跑失败，请重试。") }

    suspend fun redeliverRun(taskId: String, runId: String): Result<Unit> = runCatching {
        api.redeliverRun(taskId, runId, idempotencyKeyGenerator.next()).requireSuccess("重试交付失败，请重试。")
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "重试交付失败，请重试。") }
}

@Singleton
class ProfileAndImRepository @Inject constructor(
    private val appConfig: AppConfig,
    private val api: ProfileAndImApi,
    @UploadClient private val uploadClient: OkHttpClient,
    private val json: Json,
) {
    fun resolveUrl(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            return trimmed
        }
        return appConfig.normalizedOrigin + if (trimmed.startsWith("/")) trimmed else "/$trimmed"
    }

    private fun normalizeProfile(profile: UserProfile): UserProfile =
        profile.copy(avatarUrl = resolveUrl(profile.avatarUrl))

    suspend fun getProfile(): Result<UserProfile> = runCatching {
        normalizeProfile(api.getProfile())
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取用户资料，请重试。") }

    suspend fun updateNickname(nickname: String): Result<UserProfile> = runCatching {
        normalizeProfile(api.updateNickname(UpdateNicknameRequest(nickname = nickname)))
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "保存昵称失败，请重试。") }

    suspend fun uploadAvatar(
        fileName: String,
        contentType: String?,
        contentLength: Long = -1L,
        openStream: () -> InputStream?,
    ): Result<UserProfile> = withContext(Dispatchers.IO) {
        runCatching {
            val mediaType = contentType?.toMediaTypeOrNull() ?: "image/jpeg".toMediaType()
            val body = object : RequestBody() {
                override fun contentType(): MediaType = mediaType
                override fun contentLength(): Long = contentLength
                override fun writeTo(sink: BufferedSink) {
                    val stream = openStream() ?: throw IOException("无法读取所选图片")
                    stream.source().use { sink.writeAll(it) }
                }
            }
            val multipart = MultipartBody.Builder()
                .setType(MultipartBody.FORM)
                .addFormDataPart("file", fileName.ifBlank { "avatar.jpg" }, body)
                .build()
            val request = Request.Builder()
                .url("${appConfig.normalizedOrigin}/v1/profile/avatar")
                .put(multipart)
                .build()
            uploadClient.newCall(request).awaitOkHttp().use { response ->
                val raw = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw ApiErrorParser.parseHttpError(
                        status = response.code,
                        rawBody = raw,
                        headers = response.headers,
                        fallbackMessage = "上传头像失败，请重试。",
                    )
                }
                normalizeProfile(json.decodeFromString<UserProfile>(raw))
            }
        }.recoverCatching { throwable ->
            if (throwable is CancellationException) throw throwable
            throw ApiErrorParser.fromThrowable(throwable, fallbackMessage = "上传头像失败，请重试。")
        }
    }

    suspend fun getPreferences(): Result<UserPreferences> = runCatching {
        api.getPreferences()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取个人偏好，请重试。") }

    suspend fun patchPreferences(patch: PatchUserPreferencesRequest): Result<UserPreferences> = runCatching {
        api.patchPreferences(patch)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "保存失败，请重试。") }

    suspend fun getQqSettings(): Result<QqSettingsState> = runCatching {
        api.getQqSettings()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取 QQ 设置，请重试。") }

    suspend fun putQqBinding(request: PutQqBindingRequest): Result<QqSettingsState> = runCatching {
        api.putQqBinding(request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "保存 QQ 设置失败，请重试。") }

    suspend fun deleteQqBinding(id: String, revision: Int): Result<QqSettingsState> = runCatching {
        api.deleteQqBinding(DeleteQqBindingRequest(id = id, revision = revision))
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "解除绑定失败，请重试。") }

    suspend fun listQqSessions(after: String? = null): Result<QqSessionListResponse> = runCatching {
        api.listQqSessions(after)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取 QQ 会话。") }

    suspend fun getQqSessionHistory(sessionId: String, before: Long? = null): Result<QqSessionHistory> = runCatching {
        api.getQqSessionHistory(sessionId, before)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取 QQ 会话记录。") }

    suspend fun listAnnouncements(cursor: String? = null, limit: Int? = null): Result<AnnouncementPage> = runCatching {
        api.listAnnouncements(cursor = cursor, limit = limit)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载站内公告。") }

    suspend fun markAnnouncementRead(id: String): Result<String> = runCatching {
        api.markAnnouncementRead(id).readAt
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "标记已读失败，请重试。") }

    private suspend fun Call.awaitOkHttp(): Response = suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (cont.isActive) cont.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                if (cont.isActive) cont.resume(response) else response.close()
            }
        })
    }
}
