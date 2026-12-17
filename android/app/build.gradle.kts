import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
}

val localProperties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.isFile) {
        file.inputStream().use(::load)
    }
}

fun configString(key: String, default: String): String {
    val fromGradle = providers.gradleProperty(key).orNull
    val fromLocal = localProperties.getProperty(key)
    val raw = (fromGradle ?: fromLocal ?: default).trim()
    return raw.ifEmpty { default }
}

val appVersionCode = configString("APP_VERSION_CODE", "1").toIntOrNull()
require(appVersionCode != null && appVersionCode in 1..2_100_000_000) {
    "APP_VERSION_CODE must be an integer from 1 to 2100000000"
}
val appVersionName = configString("APP_VERSION_NAME", "0.1.0-dev")
val apiBaseUrl = configString("API_BASE_URL", "https://127.0.0.1:16481")
val selfServiceEnabled = configString("SELF_SERVICE_ENABLED", "true").equals("true", ignoreCase = true)

fun signingConfigValue(key: String): String? =
    System.getenv(key)?.takeIf { it.isNotBlank() }
        ?: providers.gradleProperty(key).orNull?.takeIf { it.isNotBlank() }
        ?: localProperties.getProperty(key)?.takeIf { it.isNotBlank() }

val releaseStoreFile = signingConfigValue("RELEASE_STORE_FILE")
val releaseStorePassword = signingConfigValue("RELEASE_STORE_PASSWORD")
val releaseKeyAlias = signingConfigValue("RELEASE_KEY_ALIAS")
val releaseKeyPassword = signingConfigValue("RELEASE_KEY_PASSWORD")
val hasReleaseSigning = !releaseStoreFile.isNullOrBlank() &&
    !releaseStorePassword.isNullOrBlank() &&
    !releaseKeyAlias.isNullOrBlank() &&
    !releaseKeyPassword.isNullOrBlank()

android {
    namespace = "com.personalagent.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.personalagent.android"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName

        buildConfigField("String", "API_BASE_URL", "\"${apiBaseUrl.replace("\"", "\\\"")}\"")
        buildConfigField("boolean", "SELF_SERVICE_ENABLED", selfServiceEnabled.toString())
    }

    if (hasReleaseSigning) {
        signingConfigs {
            create("release") {
                storeFile = rootProject.file(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(project(":core:model"))
    implementation(project(":core:designsystem"))
    implementation(project(":core:ui"))
    implementation(project(":core:storage"))
    implementation(project(":core:auth"))
    implementation(project(":core:network"))
    implementation(project(":feature:auth"))
    implementation(project(":feature:chat"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.hilt.navigation.compose)
    implementation(libs.androidx.browser)
    implementation(libs.coil.compose)
    implementation(libs.coil.network.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)

    testImplementation(libs.junit)
}

val verifyReleaseChangelog by tasks.registering {
    group = "verification"
    description = "Validates changelog.json and ensures non-dev release versions are recorded."
    val changelogFile = layout.projectDirectory.file("src/main/assets/changelog.json")
    inputs.file(changelogFile)
    inputs.property("versionName", appVersionName)
    inputs.property("versionCode", appVersionCode)

    doLast {
        val file = changelogFile.asFile
        require(file.isFile) { "Missing Android changelog asset: ${file.path}" }
        val text = file.readText(Charsets.UTF_8)
        require(text.contains("\"releases\"")) { "changelog.json must define a releases array." }
        if (!appVersionName.endsWith("-dev")) {
            val escapedName = Regex.escape(appVersionName)
            val entryPattern = Regex(
                """\{[^{}]*"versionName"\s*:\s*"$escapedName"[^{}]*"versionCode"\s*:\s*$appVersionCode\b|\{[^{}]*"versionCode"\s*:\s*$appVersionCode\b[^{}]*"versionName"\s*:\s*"$escapedName"""",
                setOf(RegexOption.DOT_MATCHES_ALL),
            )
            require(entryPattern.containsMatchIn(text)) {
                "发版前请先在 android/app/src/main/assets/changelog.json 中写入版本 $appVersionName (versionCode=$appVersionCode) 的更新日志。"
            }
        }
    }
}

tasks.named("preBuild") {
    dependsOn(verifyReleaseChangelog)
}
