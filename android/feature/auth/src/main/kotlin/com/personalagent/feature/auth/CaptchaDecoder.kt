package com.personalagent.feature.auth

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap

internal fun decodeDataUriImageBitmap(dataUri: String): ImageBitmap? = runCatching {
    val comma = dataUri.indexOf(',')
    val base64 = if (comma >= 0) dataUri.substring(comma + 1) else dataUri
    val bytes = Base64.decode(base64, Base64.DEFAULT)
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
}.getOrNull()
