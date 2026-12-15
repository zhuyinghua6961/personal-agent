package com.personalagent.core.auth

import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
abstract class AuthCoreModule {
    @Binds
    @Singleton
    abstract fun bindTokenVault(impl: EncryptedTokenVault): TokenVault
}
