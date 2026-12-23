package com.personalagent.core.model

import kotlinx.serialization.Serializable
import java.net.URI
import java.net.URLDecoder

@Serializable
data class DraftAttachmentUploadResponse(
    val id: String,
)

@Serializable
data class SpeechTranscriptionResponse(
    val text: String = "",
)

@Serializable
data class AttachmentDocument(
    val kind: String = "",
    val status: String = "unparsed",
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val segmentCount: Int? = null,
    val pageCount: Int? = null,
)

@Serializable
data class ConversationFile(
    val id: String,
    val name: String,
    val contentType: String = "",
    val size: Long = 0L,
    val document: AttachmentDocument? = null,
    val generated: Boolean = false,
    val sourceKind: String? = null,
    val sourceMeta: EmailAttachmentSourceMeta? = null,
    val messageId: String? = null,
    val agentSource: AgentFileSource? = null,
)

@Serializable
data class ConversationFilesResponse(
    val files: List<ConversationFile> = emptyList(),
)

@Serializable
data class LibraryFileItem(
    val id: String,
    val name: String,
    val contentType: String = "",
    val size: Long = 0L,
    val generated: Boolean = false,
    val sourceKind: String? = null,
    val sourceMeta: EmailAttachmentSourceMeta? = null,
    val messageId: String? = null,
    val agentSource: AgentFileSource? = null,
    val createdAt: String = "",
    val conversationId: String,
    val conversationTitle: String = "",
    val conversationArchived: Boolean = false,
    val document: AttachmentDocument? = null,
)

@Serializable
data class FileLibraryResponse(
    val files: List<LibraryFileItem> = emptyList(),
    val nextCursor: String? = null,
)

enum class FileReaderFormat {
    PDF,
    DOCX,
    XLSX,
    UNSUPPORTED,
}

fun resolveFileReaderFormat(fileName: String, format: String? = null): FileReaderFormat? {
    val ext = format?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        ?: fileName.substringAfterLast('.', missingDelimiterValue = "").lowercase()
    return when (ext) {
        "pdf" -> FileReaderFormat.PDF
        "docx" -> FileReaderFormat.DOCX
        "xlsx" -> FileReaderFormat.XLSX
        "doc", "xls" -> FileReaderFormat.UNSUPPORTED
        else -> null
    }
}

data class FileReaderTarget(
    val conversationId: String,
    val fileId: String,
    val fileName: String,
    val size: Long = 0L,
    val contentType: String = "",
    val format: String? = null,
)

@Serializable
data class WorkbookPreviewCell(
    val formula: String? = null,
    val cached: Boolean? = null,
)

@Serializable
data class WorkbookPreviewResponse(
    val sheets: List<String> = emptyList(),
    val sheet: String = "",
    val row: Int = 1,
    val column: Int = 1,
    val values: List<List<String>> = emptyList(),
    val hasRows: Boolean = false,
    val columns: Int = 0,
    val cell: WorkbookPreviewCell? = null,
)

@Serializable
data class DocumentCell(
    val address: String,
    val column: String = "",
    val value: String = "",
    val type: String = "text",
    val formula: String? = null,
    val cached: Boolean? = null,
    val numberFormat: String? = null,
    val dateSystem: String? = null,
)

@Serializable
data class DocumentSegmentLocation(
    val label: String = "",
    val sheet: String? = null,
    val heading: List<String>? = null,
    val level: Int? = null,
    val cells: List<DocumentCell>? = null,
    val header: Boolean? = null,
)

@Serializable
data class DocumentSegment(
    val ordinal: Int = 1,
    val sourceId: String,
    val text: String = "",
    val page: Int? = null,
    val lineStart: Int? = null,
    val lineEnd: Int? = null,
    val location: DocumentSegmentLocation? = null,
)

@Serializable
data class DocumentSegmentListResponse(
    val segments: List<DocumentSegment> = emptyList(),
    val nextAfter: Int? = null,
)

@Serializable
data class DocumentSegmentSingleResponse(
    val segment: DocumentSegment,
)

@Serializable
data class WebSnapshot(
    val url: String = "",
    val title: String = "",
    val snapshotId: String? = null,
    val fetchedAt: String? = null,
    val kind: String? = null,
    val clipped: Boolean? = null,
    val excerpted: Boolean? = null,
    val text: String = "",
    val submittedInFull: Boolean? = null,
    val submittedExcerpts: List<String>? = null,
)

data class DocumentLocation(
    val conversationId: String,
    val attachmentId: String,
    val sourceId: String = "",
    val cell: String? = null,
)

object DocumentLocationParser {
    private val UUID_REGEX = Regex("^[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}$", RegexOption.IGNORE_CASE)
    private val SOURCE_REGEX = Regex("^[pl][1-9]\\d{0,7}-[1-9]\\d{0,7}$")
    private val CELL_REGEX = Regex("^[A-Z]{1,3}[1-9]\\d{0,6}$")

    fun parseUrl(rawUrl: String): DocumentLocation? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return null
        val query = runCatching {
            val uri = if (trimmed.startsWith("/")) URI("https://local.invalid$trimmed") else URI(trimmed)
            uri.rawQuery
        }.getOrNull() ?: return null
        val params = parseQueryParams(query)
        val conversation = params["conversation"].orEmpty()
        val attachment = params["attachment"].orEmpty()
        val source = params["source"].orEmpty()
        val cell = params["cell"].orEmpty()

        if (!UUID_REGEX.matches(conversation) || !UUID_REGEX.matches(attachment)) return null
        if (source.isNotEmpty() && !SOURCE_REGEX.matches(source)) return null
        if (cell.isNotEmpty() && (source.isEmpty() || !CELL_REGEX.matches(cell))) return null
        return DocumentLocation(
            conversationId = conversation,
            attachmentId = attachment,
            sourceId = source,
            cell = cell.takeIf { it.isNotEmpty() },
        )
    }

    private fun parseQueryParams(rawQuery: String): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val rawKey = if (idx >= 0) pair.substring(0, idx) else pair
            val rawVal = if (idx >= 0) pair.substring(idx + 1) else ""
            val key = runCatching { URLDecoder.decode(rawKey, "UTF-8") }.getOrDefault(rawKey)
            val value = runCatching { URLDecoder.decode(rawVal, "UTF-8") }.getOrDefault(rawVal)
            out[key] = value
        }
        return out
    }
}
