package com.personalagent.core.auth

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import com.personalagent.core.model.TokenPair
import com.personalagent.core.storage.CryptoBox
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import javax.inject.Inject
import javax.inject.Singleton

interface TokenVault {
    val tokens: StateFlow<TokenPair?>
    fun currentTokens(): TokenPair?
    suspend fun load(): TokenPair?
    suspend fun save(pair: TokenPair)
    suspend fun clear()
}

@Singleton
class EncryptedTokenVault @Inject constructor(
    private val dataStore: DataStore<Preferences>,
    private val cryptoBox: CryptoBox,
) : TokenVault {
    private val json = Json { ignoreUnknownKeys = true }
    private val mutex = Mutex()
    private val state = MutableStateFlow<TokenPair?>(null)
    private var loaded = false

    override val tokens: StateFlow<TokenPair?> = state.asStateFlow()

    override fun currentTokens(): TokenPair? = state.value

    override suspend fun load(): TokenPair? = mutex.withLock {
        if (loaded) return@withLock state.value
        val encrypted = dataStore.data.first()[KEY_ENCRYPTED_TOKENS]
        val decoded = encrypted
            ?.let { cryptoBox.decrypt(it) }
            ?.let { raw -> runCatching { json.decodeFromString<TokenPair>(raw) }.getOrNull() }
        if (encrypted != null && decoded == null) {
            dataStore.edit { it.remove(KEY_ENCRYPTED_TOKENS) }
        }
        state.value = decoded
        loaded = true
        decoded
    }

    override suspend fun save(pair: TokenPair) {
        mutex.withLock {
            val encrypted = cryptoBox.encrypt(json.encodeToString(pair))
            dataStore.edit { it[KEY_ENCRYPTED_TOKENS] = encrypted }
            state.value = pair
            loaded = true
        }
    }

    override suspend fun clear() {
        mutex.withLock {
            dataStore.edit { it.remove(KEY_ENCRYPTED_TOKENS) }
            state.value = null
            loaded = true
        }
    }

    private companion object {
        val KEY_ENCRYPTED_TOKENS = stringPreferencesKey("mobile_session_tokens_v1")
    }
}
