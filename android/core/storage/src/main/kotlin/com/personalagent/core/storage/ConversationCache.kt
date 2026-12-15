package com.personalagent.core.storage

import android.content.Context
import com.personalagent.core.model.ConversationSummary
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Encrypted-at-rest conversation summary cache for instant cold-start list rendering.
 * Cleared automatically on sign-out or account switch.
 */
interface ConversationCache {
    suspend fun readSummaries(): List<ConversationSummary>
    suspend fun saveSummaries(items: List<ConversationSummary>)
    suspend fun clear()
}

@Singleton
class EncryptedFileConversationCache internal constructor(
    private val cacheFile: File,
    private val cryptoBox: CryptoBox,
) : ConversationCache {

    @Inject
    constructor(
        @ApplicationContext context: Context,
        cryptoBox: CryptoBox,
    ) : this(
        cacheFile = File(context.filesDir, CACHE_FILE_NAME),
        cryptoBox = cryptoBox,
    )

    private val mutex = Mutex()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    override suspend fun readSummaries(): List<ConversationSummary> = withContext(Dispatchers.IO) {
        mutex.withLock {
            if (!cacheFile.isFile) return@withLock emptyList()
            val ciphertext = runCatching { cacheFile.readText(Charsets.UTF_8) }.getOrNull()
                ?.takeIf { it.isNotBlank() }
                ?: return@withLock emptyList()
            val plaintext = cryptoBox.decrypt(ciphertext) ?: return@withLock emptyList()
            runCatching { json.decodeFromString<List<ConversationSummary>>(plaintext) }
                .getOrDefault(emptyList())
        }
    }

    override suspend fun saveSummaries(items: List<ConversationSummary>) = withContext(Dispatchers.IO) {
        mutex.withLock {
            runCatching {
                cacheFile.parentFile?.mkdirs()
                val encoded = json.encodeToString(items.take(MAX_CACHED_ITEMS))
                val encrypted = cryptoBox.encrypt(encoded)
                val tmp = File(cacheFile.parentFile, "${cacheFile.name}.tmp")
                tmp.writeText(encrypted, Charsets.UTF_8)
                if (!tmp.renameTo(cacheFile)) {
                    cacheFile.writeText(encrypted, Charsets.UTF_8)
                    tmp.delete()
                }
            }
            Unit
        }
    }

    override suspend fun clear() = withContext(Dispatchers.IO) {
        mutex.withLock {
            runCatching { cacheFile.delete() }
            Unit
        }
    }

    private companion object {
        const val CACHE_FILE_NAME = "conversation_summaries.enc"
        const val MAX_CACHED_ITEMS = 200
    }
}
