package com.personalagent.core.network

import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.AttachmentDocument
import com.personalagent.core.model.ConversationFile
import com.personalagent.core.model.DocumentSegment
import com.personalagent.core.model.DocumentSegmentListResponse
import com.personalagent.core.model.WebSnapshot
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class DocumentRepository @Inject constructor(
    private val appConfig: AppConfig,
    private val documentApi: DocumentApi,
) {
    fun inlineImageUrl(conversationId: String, fileId: String): String =
        "${appConfig.normalizedOrigin}/v1/conversations/$conversationId/files/$fileId?inline=1"

    fun slideImageUrl(conversationId: String, fileId: String, page: Int): String =
        "${appConfig.normalizedOrigin}/v1/conversations/$conversationId/files/$fileId/document/slide-image?page=$page"

    fun sourceShareUrl(
        conversationId: String,
        attachmentId: String,
        sourceId: String,
        cell: String? = null,
    ): String = buildString {
        append(appConfig.normalizedOrigin)
        append("/?conversation=")
        append(conversationId)
        append("&attachment=")
        append(attachmentId)
        append("&source=")
        append(sourceId)
        if (!cell.isNullOrBlank()) {
            append("&cell=")
            append(cell)
        }
    }

    suspend fun listFiles(conversationId: String): Result<List<ConversationFile>> = runCatching {
        documentApi.listConversationFiles(conversationId).files
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载文件列表，请重试。")
    }

    suspend fun deleteFile(conversationId: String, fileId: String): Result<Unit> = runCatching {
        val res = documentApi.deleteConversationFile(conversationId, fileId)
        if (!res.isSuccessful) {
            throw ApiErrorParser.parseHttpError(
                status = res.code(),
                rawBody = runCatching { res.errorBody()?.string() }.getOrNull(),
                headers = res.headers(),
                fallbackMessage = "文件删除失败，请重试。",
            )
        }
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "文件删除失败，请重试。")
    }

    suspend fun parseDocument(conversationId: String, fileId: String): Result<AttachmentDocument> = runCatching {
        documentApi.parseDocument(conversationId, fileId)
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "触发文档解析失败，请重试。")
    }

    suspend fun listSegments(
        conversationId: String,
        fileId: String,
        page: Int? = null,
        after: Int? = null,
        limit: Int = 10,
    ): Result<DocumentSegmentListResponse> = runCatching {
        documentApi.listDocumentSegments(
            conversationId = conversationId,
            fileId = fileId,
            page = page,
            after = after,
            limit = limit,
        )
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载文档位置。")
    }

    suspend fun getSegment(
        conversationId: String,
        fileId: String,
        sourceId: String,
    ): Result<DocumentSegment> = runCatching {
        documentApi.getDocumentSegment(conversationId, fileId, sourceId).segment
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载文档位置。")
    }

    suspend fun getWebSnapshot(
        conversationId: String,
        snapshotId: String,
        turnId: String,
    ): Result<WebSnapshot> = runCatching {
        documentApi.getWebSnapshot(conversationId, snapshotId, turnId)
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载这份网页资料。")
    }
}
