package com.personalagent.core.model

enum class ThemePreference(val storageValue: String) {
    SYSTEM("system"),
    LIGHT("light"),
    DARK("dark"),
    ;

    companion object {
        fun fromStorage(raw: String?): ThemePreference =
            entries.firstOrNull { it.storageValue == raw } ?: SYSTEM
    }
}
