package com.personalagent.core.network

import javax.inject.Qualifier

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class UnauthenticatedClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class StandardClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class StandardStageClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class UploadClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class AsrClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class ApkDownloadClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class SseClient

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class PublicRetrofit

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class AuthenticatedRetrofit

@Qualifier
@Retention(AnnotationRetention.BINARY)
annotation class StandardStageRetrofit
