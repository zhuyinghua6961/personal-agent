package com.personalagent.core.network

import com.personalagent.core.model.ApiException
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.AttachmentDocument
import com.personalagent.core.model.ConversationFile
import com.personalagent.core.model.DocumentSegment
import com.personalagent.core.model.DocumentSegmentListResponse
import com.personalagent.core.model.FileLibraryResponse
import com.personalagent.core.model.WebSnapshot
import com.personalagent.core.model.WorkbookPreviewResponse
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

    suspend fun listAccountFiles(
        source: String? = null,
        kind: String? = null,
        query: String? = null,
        cursor: String? = null,
        limit: Int = 40,
    ): Result<FileLibraryResponse> = runCatching {
        documentApi.listAccountFiles(
            source = source?.takeIf { it.isNotBlank() && it != "all" },
            kind = kind?.takeIf { it.isNotBlank() && it != "all" },
            query = query?.trim()?.takeIf { it.isNotEmpty() },
            cursor = cursor?.takeIf { it.isNotBlank() },
            limit = limit,
        )
    }.recoverCatching {
        throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载文件库，请重试。")
    }

    suspend fun getWorkbookPreview(
        conversationId: String,
        fileId: String,
        sheet: String? = null,
        row: Int = 1,
        column: Int = 1,
        cell: String? = null,
    ): Result<WorkbookPreviewResponse> = runCatching {
        documentApi.getWorkbookPreview(
            conversationId = conversationId,
            fileId = fileId,
            sheet = sheet?.takeIf { it.isNotBlank() },
            row = row,
            column = column,
            cell = cell?.takeIf { it.isNotBlank() },
        )
    }.recoverCatching { throwable ->
        val err = ApiErrorParser.fromThrowable(throwable, fallbackMessage = "无法加载表格预览，请重试或下载原件。")
        throw ApiException(
            status = err.status,
            code = err.code,
            message = mapFileReaderErrorMessage(err.status, err.message),
            requestId = err.requestId,
        )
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

internal fun mapFileReaderErrorMessage(status: Int, fallback: String): String = when (status) {
    413 -> "文件超出在线预览大小限制，请下载原件查看。"
    415 -> "此文件格式暂不支持在线预览，请下载原件查看。"
    404 -> "文件不存在或无法访问。"
    503 -> "预览服务暂时繁忙，请稍后重试。"
    504 -> "预览加载超时，请重试或下载原件。"
    else -> fallback.ifBlank { "无法加载预览，请重试或下载原件。" }
}
