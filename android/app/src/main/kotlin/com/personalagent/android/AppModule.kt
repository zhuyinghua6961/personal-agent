package com.personalagent.android

import android.content.Context
import com.personalagent.core.model.AppChangelog
import com.personalagent.core.model.AppChangelogParser
import com.personalagent.core.model.AppConfig
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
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
        versionName = BuildConfig.VERSION_NAME,
        versionCode = BuildConfig.VERSION_CODE,
    )

    @Provides
    @Singleton
    fun provideAppChangelog(@ApplicationContext context: Context): AppChangelog = runCatching {
        context.assets.open("changelog.json").bufferedReader().use { reader ->
            AppChangelogParser.parse(reader.readText())
        }
    }.getOrDefault(AppChangelog())
}
