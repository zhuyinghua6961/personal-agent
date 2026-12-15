package com.personalagent.core.storage

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.preferencesDataStore
import dagger.Binds
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

private val Context.appDataStore: DataStore<Preferences> by preferencesDataStore(name = "personal_agent_prefs")

@Module
@InstallIn(SingletonComponent::class)
object StorageProvidesModule {
    @Provides
    @Singleton
    fun providePreferencesDataStore(@ApplicationContext context: Context): DataStore<Preferences> =
        context.appDataStore
}

@Module
@InstallIn(SingletonComponent::class)
abstract class StorageBindsModule {
    @Binds
    @Singleton
    abstract fun bindCryptoBox(impl: AndroidKeystoreCryptoBox): CryptoBox

    @Binds
    @Singleton
    abstract fun bindConversationCache(impl: EncryptedFileConversationCache): ConversationCache
}
