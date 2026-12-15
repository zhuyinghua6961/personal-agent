package com.personalagent.core.storage

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import com.personalagent.core.model.ThemePreference
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class AppPreferencesStore @Inject constructor(
    private val dataStore: DataStore<Preferences>,
) {
    val themePreference: Flow<ThemePreference> = dataStore.data.map { prefs ->
        ThemePreference.fromStorage(prefs[KEY_THEME])
    }

    val defaultModelId: Flow<String?> = dataStore.data.map { prefs ->
        prefs[KEY_DEFAULT_MODEL]
    }

    suspend fun setThemePreference(preference: ThemePreference) {
        dataStore.edit { prefs ->
            if (preference == ThemePreference.SYSTEM) {
                prefs.remove(KEY_THEME)
            } else {
                prefs[KEY_THEME] = preference.storageValue
            }
        }
    }

    suspend fun setDefaultModelId(modelId: String?) {
        dataStore.edit { prefs ->
            if (modelId.isNullOrBlank()) {
                prefs.remove(KEY_DEFAULT_MODEL)
            } else {
                prefs[KEY_DEFAULT_MODEL] = modelId
            }
        }
    }

    private companion object {
        val KEY_THEME = stringPreferencesKey("theme_preference")
        val KEY_DEFAULT_MODEL = stringPreferencesKey("default_model_id")
    }
}
