package com.personalagent.feature.chat

import com.personalagent.core.model.Message

internal const val MESSAGE_STREAM_BOTTOM_ANCHOR_KEY = "__message_stream_bottom_anchor__"

internal data class BottomViewportMetrics(
    val totalItemsCount: Int,
    val lastVisibleItemIndex: Int?,
    val lastVisibleItemBottomPx: Int,
    val viewportBottomPx: Int,
    val canScrollForward: Boolean,
) {
    val distanceToBottomPx: Int
        get() {
            if (totalItemsCount == 0 || !canScrollForward) return 0
            val lastIdx = lastVisibleItemIndex ?: return Int.MAX_VALUE
            if (lastIdx < totalItemsCount - 1) return Int.MAX_VALUE
            return (lastVisibleItemBottomPx - viewportBottomPx).coerceAtLeast(0)
        }

    fun isAtBottom(thresholdPx: Int): Boolean = distanceToBottomPx <= thresholdPx
}

internal class MessageStreamFollowController(
    initialAutoFollow: Boolean = true,
) {
    var autoFollow: Boolean = initialAutoFollow
        private set

    /** Tracks the latest vertical drag direction from user touch input (> 0 = finger down / scrolling up). */
    private var lastUserDragDeltaY: Float = 0f

    fun onUserPreScroll(deltaY: Float): Boolean {
        if (deltaY == 0f) return autoFollow
        lastUserDragDeltaY = deltaY
        if (deltaY > 0f) {
            autoFollow = false
        }
        return autoFollow
    }

    fun onViewportChanged(metrics: BottomViewportMetrics, reattachThresholdPx: Int): Boolean {
        if (!autoFollow && lastUserDragDeltaY < 0f && metrics.isAtBottom(reattachThresholdPx)) {
            autoFollow = true
        }
        return autoFollow
    }

    fun onJumpToBottomClicked(): Boolean {
        autoFollow = true
        lastUserDragDeltaY = 0f
        return autoFollow
    }

    fun onLocateMessageRequested(): Boolean {
        autoFollow = false
        lastUserDragDeltaY = 0f
        return autoFollow
    }

    fun onNewTurnSubmitted(): Boolean {
        autoFollow = true
        lastUserDragDeltaY = 0f
        return autoFollow
    }

    fun reset(): Boolean {
        autoFollow = true
        lastUserDragDeltaY = 0f
        return autoFollow
    }
}

internal fun computeStreamTailSignature(messages: List<Message>): String {
    val last = messages.lastOrNull() ?: return "0"
    val stepFingerprint = last.steps.orEmpty().joinToString("|") { step ->
        val mcp = step.activity?.mcp
        "${step.id}:${step.status}:${step.errorCode ?: ""}:${step.summary?.length ?: 0}:${step.activity?.resultSummary?.length ?: 0}:${step.activity?.sources?.size ?: 0}:${mcp?.confirmation ?: ""}:${mcp?.resultCount ?: -1}"
    }
    return "${messages.size}:${last.id}:${last.status}:${last.content.length}:${last.artifacts?.size ?: 0}:${last.error?.message?.length ?: 0}:$stepFingerprint"
}
