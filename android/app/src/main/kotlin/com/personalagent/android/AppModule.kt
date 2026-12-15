package com.personalagent.android

import com.personalagent.core.model.AppConfig
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object AppModule {
    @Provides
    @Singleton
    fun provideAppConfig(): AppConfig = AppConfig(
        apiBaseUrl = BuildConfig.API_BASE_URL,
        selfServiceEnabled = BuildConfig.SELF_SERVICE_ENABLED,
        isDebug = BuildConfig.DEBUG,
    )
}
