# Kotlinx Serialization
-keepattributes *Annotation*, InnerClasses, Signature
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class com.personalagent.core.model.**$$serializer { *; }
-keepclassmembers class com.personalagent.core.model.** {
    *** Companion;
}
-keepclasseswithmembers class com.personalagent.core.model.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class com.personalagent.core.network.**$$serializer { *; }
-keepclassmembers class com.personalagent.core.network.** {
    *** Companion;
}
-keepclasseswithmembers class com.personalagent.core.network.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Retrofit service interfaces
-keep,allowobfuscation,allowshrinking interface com.personalagent.core.network.**Api { *; }

# OkHttp / Okio optional platform classes
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn okhttp3.internal.platform.**
