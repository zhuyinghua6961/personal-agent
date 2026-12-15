# Kotlinx Serialization
-keepattributes *Annotation*, InnerClasses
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
