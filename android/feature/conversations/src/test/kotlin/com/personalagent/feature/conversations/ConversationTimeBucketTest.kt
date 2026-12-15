package com.personalagent.feature.conversations

import com.personalagent.core.model.ConversationSummary
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class ConversationTimeBucketTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    // 2026-04-10 15:00:00+08:00
    private val nowMillis = Instant.parse("2026-04-10T07:00:00Z").toEpochMilli()

    @Test
    fun bucketsTimestampsIntoTodayLast7DaysAndEarlier() {
        assertEquals(
            ConversationTimeBucket.TODAY,
            bucketForTimestamp("2026-04-10T01:00:00Z", nowMillis, zone),
        )
        assertEquals(
            ConversationTimeBucket.TODAY,
            bucketForTimestamp("2026-04-09T16:00:00Z", nowMillis, zone), // 00:00+08:00 today
        )
        assertEquals(
            ConversationTimeBucket.LAST_7_DAYS,
            bucketForTimestamp("2026-04-09T15:59:59Z", nowMillis, zone), // 23:59:59 yesterday
        )
        assertEquals(
            ConversationTimeBucket.LAST_7_DAYS,
            bucketForTimestamp("2026-04-03T16:00:00Z", nowMillis, zone), // 6 days ago 00:00+08:00
        )
        assertEquals(
            ConversationTimeBucket.EARLIER,
            bucketForTimestamp("2026-04-03T15:59:59Z", nowMillis, zone),
        )
        assertEquals(
            ConversationTimeBucket.EARLIER,
            bucketForTimestamp("not-a-timestamp", nowMillis, zone),
        )
    }

    @Test
    fun groupsAndFiltersPinnedRecentAndArchivedConversations() {
        val list = listOf(
            ConversationSummary(id = "p1", title = "置顶周报", updatedAt = "2026-04-01T00:00:00Z", pinned = true),
            ConversationSummary(id = "r1", title = "今日分析", updatedAt = "2026-04-10T06:00:00Z"),
            ConversationSummary(id = "r2", title = "上周周报", updatedAt = "2026-04-06T06:00:00Z"),
            ConversationSummary(id = "r3", title = "旧文档", updatedAt = "2026-03-01T00:00:00Z"),
            ConversationSummary(id = "a1", title = "归档周报", updatedAt = "2026-04-10T05:00:00Z", archived = true),
        )

        val all = groupConversations(list, query = "", nowMillis = nowMillis, zoneId = zone)
        assertEquals(listOf("p1"), all.pinned.map { it.id })
        assertEquals(3, all.totalRecent)
        assertEquals(
            listOf(
                ConversationTimeBucket.TODAY,
                ConversationTimeBucket.LAST_7_DAYS,
                ConversationTimeBucket.EARLIER,
            ),
            all.recentByBucket.map { it.first },
        )
        assertEquals(listOf("a1"), all.archived.map { it.id })

        val filtered = groupConversations(list, query = "周报", nowMillis = nowMillis, zoneId = zone)
        assertEquals(listOf("p1"), filtered.pinned.map { it.id })
        assertEquals(listOf("r2"), filtered.recentByBucket.flatMap { it.second }.map { it.id })
        assertEquals(listOf("a1"), filtered.archived.map { it.id })
    }
}
