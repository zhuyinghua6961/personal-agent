package com.personalagent.core.storage

import com.personalagent.core.model.ConversationSummary
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class EncryptedFileConversationCacheTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private val fakeCrypto = object : CryptoBox {
        override fun encrypt(plaintext: String): String = "ENC:" + plaintext.reversed()
        override fun decrypt(ciphertext: String): String? =
            if (ciphertext.startsWith("ENC:")) ciphertext.removePrefix("ENC:").reversed() else null
    }

    @Test
    fun roundTripsEncryptedSummariesAndClearsCleanly() = runTest {
        val file = File(tempFolder.root, "summaries.enc")
        val cache = EncryptedFileConversationCache(file, fakeCrypto)

        assertEquals(emptyList<ConversationSummary>(), cache.readSummaries())

        val input = listOf(
            ConversationSummary(id = "c1", title = "机密季度汇报", updatedAt = "2026-04-10T08:00:00Z", pinned = true),
            ConversationSummary(id = "c2", title = "日常问答", updatedAt = "2026-04-09T08:00:00Z"),
        )
        cache.saveSummaries(input)
        assertTrue(file.isFile)
        // Verify data on disk is encrypted, not plaintext
        assertFalse(file.readText().contains("机密季度汇报"))
        assertEquals(input, cache.readSummaries())

        cache.clear()
        assertFalse(file.exists())
        assertEquals(emptyList<ConversationSummary>(), cache.readSummaries())
    }
}
