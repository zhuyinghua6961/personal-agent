package com.personalagent.core.network

import com.personalagent.core.model.AttachmentDocument
import com.personalagent.core.model.ConversationFilesResponse
import com.personalagent.core.model.DocumentSegmentListResponse
import com.personalagent.core.model.DocumentSegmentSingleResponse
import com.personalagent.core.model.FileLibraryResponse
import com.personalagent.core.model.WebSnapshot
import com.personalagent.core.model.WorkbookPreviewResponse
import retrofit2.Response
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

interface DocumentApi {
    @DELETE("v1/attachments/drafts/{uploadId}")
    suspend fun discardDraftAttachment(@Path("uploadId") uploadId: String): Response<Unit>

    @GET("v1/files")
    suspend fun listAccountFiles(
        @Query("source") source: String? = null,
        @Query("kind") kind: String? = null,
        @Query("q") query: String? = null,
        @Query("cursor") cursor: String? = null,
        @Query("limit") limit: Int? = null,
    ): FileLibraryResponse

    @GET("v1/conversations/{conversationId}/files")
    suspend fun listConversationFiles(
        @Path("conversationId") conversationId: String,
    ): ConversationFilesResponse

    @GET("v1/conversations/{conversationId}/files/{fileId}/preview/workbook")
    suspend fun getWorkbookPreview(
        @Path("conversationId") conversationId: String,
        @Path("fileId") fileId: String,
        @Query("sheet") sheet: String? = null,
        @Query("row") row: Int = 1,
        @Query("column") column: Int = 1,
        @Query("cell") cell: String? = null,
    ): WorkbookPreviewResponse

    @DELETE("v1/conversations/{conversationId}/files/{fileId}")
    suspend fun deleteConversationFile(
        @Path("conversationId") conversationId: String,
        @Path("fileId") fileId: String,
    ): Response<Unit>

    @POST("v1/conversations/{conversationId}/files/{fileId}/document")
    suspend fun parseDocument(
        @Path("conversationId") conversationId: String,
        @Path("fileId") fileId: String,
    ): AttachmentDocument

    @GET("v1/conversations/{conversationId}/files/{fileId}/document/segments")
    suspend fun listDocumentSegments(
        @Path("conversationId") conversationId: String,
        @Path("fileId") fileId: String,
        @Query("page") page: Int? = null,
        @Query("after") after: Int? = null,
        @Query("limit") limit: Int? = null,
    ): DocumentSegmentListResponse

    @GET("v1/conversations/{conversationId}/files/{fileId}/document/segments/{sourceId}")
    suspend fun getDocumentSegment(
        @Path("conversationId") conversationId: String,
        @Path("fileId") fileId: String,
        @Path("sourceId") sourceId: String,
    ): DocumentSegmentSingleResponse

    @GET("v1/conversations/{conversationId}/web-snapshots/{snapshotId}")
    suspend fun getWebSnapshot(
        @Path("conversationId") conversationId: String,
        @Path("snapshotId") snapshotId: String,
        @Query("turn") turnId: String,
    ): WebSnapshot
}
