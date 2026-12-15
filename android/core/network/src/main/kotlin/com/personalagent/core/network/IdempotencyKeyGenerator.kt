package com.personalagent.core.network

import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class IdempotencyKeyGenerator @Inject constructor() {
    fun next(): String = UUID.randomUUID().toString()
}
