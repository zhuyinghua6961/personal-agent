package com.personalagent.core.network

import com.personalagent.core.model.AppConfig
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import java.util.concurrent.TimeUnit
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object NetworkModule {

    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    @Provides
    @Singleton
    fun provideJson(): Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    @Provides
    @Singleton
    @UnauthenticatedClient
    fun provideUnauthenticatedClient(appConfig: AppConfig): OkHttpClient =
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .applyDebugLogging(appConfig)
            .build()

    @Provides
    @Singleton
    @StandardClient
    fun provideStandardClient(
        @UnauthenticatedClient base: OkHttpClient,
        bearerAuthInterceptor: BearerAuthInterceptor,
        suspendedAccountInterceptor: SuspendedAccountInterceptor,
        tokenRefreshAuthenticator: TokenRefreshAuthenticator,
    ): OkHttpClient = base.newBuilder()
        .addInterceptor(bearerAuthInterceptor)
        .addInterceptor(suspendedAccountInterceptor)
        .authenticator(tokenRefreshAuthenticator)
        .build()

    /** Aligned with backend-go/internal/timeouts/defaults.env STANDARD_STAGE_TIMEOUT_SECONDS=120 + margin. */
    @Provides
    @Singleton
    @StandardStageClient
    fun provideStandardStageClient(@StandardClient standard: OkHttpClient): OkHttpClient =
        standard.newBuilder()
            .readTimeout(130, TimeUnit.SECONDS)
            .build()

    /** Aligned with backend-go/internal/timeouts/defaults.env FILE_IO_TIMEOUT_SECONDS=120 + margin. */
    @Provides
    @Singleton
    @UploadClient
    fun provideUploadClient(@StandardClient standard: OkHttpClient): OkHttpClient =
        standard.newBuilder()
            .writeTimeout(130, TimeUnit.SECONDS)
            .readTimeout(130, TimeUnit.SECONDS)
            .build()

    /** Aligned with backend-go/internal/timeouts/defaults.env RECOGNITION_TIMEOUT_SECONDS=300 + margin. */
    @Provides
    @Singleton
    @AsrClient
    fun provideAsrClient(@StandardClient standard: OkHttpClient): OkHttpClient =
        standard.newBuilder()
            .writeTimeout(60, TimeUnit.SECONDS)
            .readTimeout(310, TimeUnit.SECONDS)
            .build()

    /** Unauthenticated streaming client for resumable APK downloads (never forwards Bearer tokens). */
    @Provides
    @Singleton
    @ApkDownloadClient
    fun provideApkDownloadClient(@UnauthenticatedClient base: OkHttpClient): OkHttpClient =
        base.newBuilder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()

    /** Long-lived SSE stream; lifecycle & heartbeat manage reconnection. */
    @Provides
    @Singleton
    @SseClient
    fun provideSseClient(@StandardClient standard: OkHttpClient): OkHttpClient =
        standard.newBuilder()
            .readTimeout(0, TimeUnit.SECONDS)
            .build()

    @Provides
    @Singleton
    @PublicRetrofit
    fun providePublicRetrofit(
        appConfig: AppConfig,
        @UnauthenticatedClient client: OkHttpClient,
        json: Json,
    ): Retrofit = Retrofit.Builder()
        .baseUrl(appConfig.retrofitBaseUrl)
        .client(client)
        .addConverterFactory(json.asConverterFactory(JSON_MEDIA_TYPE))
        .build()

    @Provides
    @Singleton
    @AuthenticatedRetrofit
    fun provideAuthenticatedRetrofit(
        appConfig: AppConfig,
        @StandardClient client: OkHttpClient,
        json: Json,
    ): Retrofit = Retrofit.Builder()
        .baseUrl(appConfig.retrofitBaseUrl)
        .client(client)
        .addConverterFactory(json.asConverterFactory(JSON_MEDIA_TYPE))
        .build()

    @Provides
    @Singleton
    @StandardStageRetrofit
    fun provideStandardStageRetrofit(
        appConfig: AppConfig,
        @StandardStageClient client: OkHttpClient,
        json: Json,
    ): Retrofit = Retrofit.Builder()
        .baseUrl(appConfig.retrofitBaseUrl)
        .client(client)
        .addConverterFactory(json.asConverterFactory(JSON_MEDIA_TYPE))
        .build()

    @Provides
    @Singleton
    fun providePublicAuthApi(@PublicRetrofit retrofit: Retrofit): PublicAuthApi =
        retrofit.create(PublicAuthApi::class.java)

    @Provides
    @Singleton
    fun provideAppUpdateApi(@PublicRetrofit retrofit: Retrofit): AppUpdateApi =
        retrofit.create(AppUpdateApi::class.java)

    @Provides
    @Singleton
    fun provideAuthenticatedAuthApi(@AuthenticatedRetrofit retrofit: Retrofit): AuthenticatedAuthApi =
        retrofit.create(AuthenticatedAuthApi::class.java)

    @Provides
    @Singleton
    fun provideWorkspaceApi(@AuthenticatedRetrofit retrofit: Retrofit): WorkspaceApi =
        retrofit.create(WorkspaceApi::class.java)

    @Provides
    @Singleton
    fun provideDocumentApi(@AuthenticatedRetrofit retrofit: Retrofit): DocumentApi =
        retrofit.create(DocumentApi::class.java)

    @Provides
    @Singleton
    fun provideBillingApi(@AuthenticatedRetrofit retrofit: Retrofit): BillingApi =
        retrofit.create(BillingApi::class.java)

    @Provides
    @Singleton
    fun provideSharingApi(@AuthenticatedRetrofit retrofit: Retrofit): SharingApi =
        retrofit.create(SharingApi::class.java)

    @Provides
    @Singleton
    fun provideSkillMarketApi(@AuthenticatedRetrofit retrofit: Retrofit): SkillMarketApi =
        retrofit.create(SkillMarketApi::class.java)

    @Provides
    @Singleton
    fun provideScheduledTasksApi(@AuthenticatedRetrofit retrofit: Retrofit): ScheduledTasksApi =
        retrofit.create(ScheduledTasksApi::class.java)

    @Provides
    @Singleton
    fun provideProfileAndImApi(@AuthenticatedRetrofit retrofit: Retrofit): ProfileAndImApi =
        retrofit.create(ProfileAndImApi::class.java)

    @Provides
    @Singleton
    fun provideMcpApi(@StandardStageRetrofit retrofit: Retrofit): McpApi =
        retrofit.create(McpApi::class.java)

    @Provides
    @Singleton
    fun provideMailboxApi(@StandardStageRetrofit retrofit: Retrofit): MailboxApi =
        retrofit.create(MailboxApi::class.java)

    private fun OkHttpClient.Builder.applyDebugLogging(appConfig: AppConfig): OkHttpClient.Builder {
        if (appConfig.isDebug) {
            val logger = HttpLoggingInterceptor().apply {
                level = HttpLoggingInterceptor.Level.BASIC
                redactHeader("Authorization")
                redactHeader("Cookie")
                redactHeader("Set-Cookie")
            }
            addInterceptor(logger)
        }
        return this
    }
}
