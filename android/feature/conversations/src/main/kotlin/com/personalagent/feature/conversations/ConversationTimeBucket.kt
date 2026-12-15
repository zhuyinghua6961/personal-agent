package com.personalagent.feature.conversations

import com.personalagent.core.model.ConversationSummary
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.Locale

enum class ConversationTimeBucket(val label: String) {
    TODAY("今天"),
    LAST_7_DAYS("近 7 天"),
    EARLIER("更早"),
}

data class BucketedConversations(
    val pinned: List<ConversationSummary>,
    val recentByBucket: List<Pair<ConversationTimeBucket, List<ConversationSummary>>>,
    val archived: List<ConversationSummary>,
    val totalRecent: Int,
)

private const val MILLIS_PER_DAY = 86_400_000L

fun bucketForTimestamp(
    isoTimestamp: String?,
    nowMillis: Long = System.currentTimeMillis(),
    zoneId: ZoneId = ZoneId.systemDefault(),
): ConversationTimeBucket {
    if (isoTimestamp.isNullOrBlank()) return ConversationTimeBucket.EARLIER
    val epochMillis = parseIsoMillis(isoTimestamp) ?: return ConversationTimeBucket.EARLIER
    val startOfTodayMillis = Instant.ofEpochMilli(nowMillis)
        .atZone(zoneId)
        .toLocalDate()
        .atStartOfDay(zoneId)
        .toInstant()
        .toEpochMilli()
    return when {
        epochMillis >= startOfTodayMillis -> ConversationTimeBucket.TODAY
        epochMillis >= startOfTodayMillis - 6L * MILLIS_PER_DAY -> ConversationTimeBucket.LAST_7_DAYS
        else -> ConversationTimeBucket.EARLIER
    }
}

private fun parseIsoMillis(iso: String): Long? = runCatching {
    Instant.parse(iso).toEpochMilli()
}.recoverCatching {
    OffsetDateTime.parse(iso).toInstant().toEpochMilli()
}.getOrNull()

fun groupConversations(
    list: List<ConversationSummary>,
    query: String,
    nowMillis: Long = System.currentTimeMillis(),
    zoneId: ZoneId = ZoneId.systemDefault(),
): BucketedConversations {
    val term = query.trim().lowercase(Locale.ROOT)
    val filtered = if (term.isEmpty()) {
        list
    } else {
        list.filter { it.title.lowercase(Locale.ROOT).contains(term) }
    }
    val archived = filtered.filter { it.archived }
    val pinned = filtered.filter { it.pinned && !it.archived }
    val recent = filtered.filter { !it.pinned && !it.archived }

    val bucketMap = linkedMapOf<ConversationTimeBucket, MutableList<ConversationSummary>>()
    for (item in recent) {
        val bucket = bucketForTimestamp(item.updatedAt, nowMillis = nowMillis, zoneId = zoneId)
        bucketMap.getOrPut(bucket) { mutableListOf() }.add(item)
    }
    val ordered = ConversationTimeBucket.entries.mapNotNull { bucket ->
        val items = bucketMap[bucket]
        if (items.isNullOrEmpty()) null else bucket to items.toList()
    }
    return BucketedConversations(
        pinned = pinned,
        recentByBucket = ordered,
        archived = archived,
        totalRecent = recent.size,
    )
}
