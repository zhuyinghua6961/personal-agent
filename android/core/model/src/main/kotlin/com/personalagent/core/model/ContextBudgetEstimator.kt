package com.personalagent.core.model

import kotlin.math.ceil

/**
 * Exact port of frontend/user/src/ContextUsage.tsx token estimation.
 */
fun estimateDraftTokens(text: String, tokenizer: String?): Int {
    if (tokenizer == "utf8") {
        return text.toByteArray(Charsets.UTF_8).size
    }
    var ascii = 0
    var other = 0
    var i = 0
    while (i < text.length) {
        val codePoint = text.codePointAt(i)
        val charCount = Character.charCount(codePoint)
        if (codePoint < 128) ascii++ else other += charCount
        i += charCount
    }
    return ceil(ascii / 3.5 + other).toInt()
}
