package com.personalagent.core.network

import com.personalagent.core.model.CreateMcpConnectionResponse
import com.personalagent.core.model.DeleteMcpConnectionResponse
import com.personalagent.core.model.McpConfirmationResponse
import com.personalagent.core.model.McpConnection
import com.personalagent.core.model.McpSettings
import com.personalagent.core.model.SaveMcpConnectionRequest
import com.personalagent.core.model.TestMcpConnectionRequest
import com.personalagent.core.model.TestMcpConnectionResponse
import kotlinx.serialization.json.JsonObject
import retrofit2.http.Body
import retrofit2.http.DELETE
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.PUT
import retrofit2.http.Path
import javax.inject.Inject
import javax.inject.Singleton

interface McpApi {
    @GET("v1/mcp/connections")
    suspend fun listConnections(): McpSettings

    @POST("v1/mcp/connections")
    suspend fun createConnection(
        @Body body: JsonObject = JsonObject(emptyMap()),
    ): CreateMcpConnectionResponse

    @POST("v1/mcp/connections/{connectionId}/test")
    suspend fun testConnection(
        @Path("connectionId") connectionId: String,
        @Body body: TestMcpConnectionRequest,
    ): TestMcpConnectionResponse

    @PUT("v1/mcp/connections/{connectionId}")
    suspend fun saveConnection(
        @Path("connectionId") connectionId: String,
        @Body body: SaveMcpConnectionRequest,
    ): McpConnection

    @DELETE("v1/mcp/connections/{connectionId}")
    suspend fun deleteConnection(
        @Path("connectionId") connectionId: String,
    ): DeleteMcpConnectionResponse

    @GET("v1/conversations/{conversationId}/turns/{turnId}/mcp-confirmation")
    suspend fun getConfirmation(
        @Path("conversationId") conversationId: String,
        @Path("turnId") turnId: String,
    ): McpConfirmationResponse
}

@Singleton
class McpRepository @Inject constructor(
    private val api: McpApi,
) {
    suspend fun listConnections(): Result<McpSettings> = runCatching {
        api.listConnections()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载 MCP 连接，请重试。") }

    suspend fun createConnection(): Result<CreateMcpConnectionResponse> = runCatching {
        api.createConnection()
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "创建 MCP 连接失败，请重试。") }

    suspend fun testConnection(
        connectionId: String,
        request: TestMcpConnectionRequest,
    ): Result<TestMcpConnectionResponse> = runCatching {
        api.testConnection(connectionId, request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "连接测试失败，请检查配置后重试。") }

    suspend fun saveConnection(
        connectionId: String,
        request: SaveMcpConnectionRequest,
    ): Result<McpConnection> = runCatching {
        api.saveConnection(connectionId, request)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "保存 MCP 连接失败，请重试。") }

    suspend fun deleteConnection(connectionId: String): Result<Unit> = runCatching {
        api.deleteConnection(connectionId)
        Unit
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "删除 MCP 连接失败，请重试。") }

    suspend fun getConfirmation(
        conversationId: String,
        turnId: String,
    ): Result<McpConfirmationResponse> = runCatching {
        api.getConfirmation(conversationId, turnId)
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法读取 MCP 调用确认信息。") }
}
