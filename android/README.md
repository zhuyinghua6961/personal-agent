# Personal Agent Native Android App

100% 原生 Kotlin + Jetpack Compose Android 客户端（零 WebView），通过构建期配置连接现有 Go 后端服务。

## 环境要求

- **JDK 17**（AGP 8.7.3 要求 JDK 17；macOS 若系统默认 JDK 版本更高，请显式设置 `JAVA_HOME`）
- **Android SDK**（`compileSdk = 35`、`minSdk = 26`）

## 本地配置

1. 复制模板文件：
   ```sh
   cp android/local.properties.example android/local.properties
   ```
2. 在 `android/local.properties`（已列入 `.gitignore`）中填写本机 SDK 与后端地址：
   ```properties
   sdk.dir=/path/to/Android/sdk
   API_BASE_URL=https://your-personal-agent-domain.example.com
   SELF_SERVICE_ENABLED=true
   ```
   本地模拟器调试直连宿主机时可使用 `https://10.0.2.2:16481`（Debug 构建配置已通过 `app/src/debug/res/xml/network_security_config.xml` 允许用户 CA 证书与本地回环调试；Release 构建严格禁用明文与非系统 CA）。

## 构建与测试

```sh
cd android
./gradlew :core:model:test testDebugUnitTest assembleDebug assembleRelease --no-daemon
```

产物路径：
- Debug APK：`android/app/build/outputs/apk/debug/app-debug.apk`
- Release APK（R8 混淆与资源裁剪）：`android/app/build/outputs/apk/release/app-release-unsigned.apk`（配置签名参数后为 `app-release.apk`）

## 深度链接测试

客户端已注册 `personalagent://open` 深度链接，支持直达会话或文档单元格位置：

```sh
adb shell am start -W -a android.intent.action.VIEW \
  -d "personalagent://open?conversation=<conversation-uuid>"

adb shell am start -W -a android.intent.action.VIEW \
  -d "personalagent://open?conversation=<conversation-uuid>&attachment=<attachment-uuid>&source=l12-12&cell=B5"
```

如需启用 HTTPS App Links，请在服务端 `/.well-known/assetlinks.json` 部署应用签名 SHA-256 指纹，并在 `AndroidManifest.xml` 对应域名补全 `android:autoVerify="true"` 的 `https` `<intent-filter>`。

## 发布 Android 更新

每次发布新版本前，请按以下顺序操作：

1. **写入更新日志（必需）**：在 `android/app/src/main/assets/changelog.json` 的 `releases` 数组最顶部追加本次版本记录（`versionName`、`versionCode`、`date`、`title`、`summary`、`changes`；每条 `changes` 的 `type` 为 `added` / `improved` / `fixed`）。构建正式版本号（非 `-dev` 后缀）时，Gradle 的 `verifyReleaseChangelog` 任务会自动校验当前 `APP_VERSION_NAME` 与 `APP_VERSION_CODE` 已在 `changelog.json` 中登记。
2. **构建并签名 APK**：通过 Gradle 参数设置版本，例如 `./gradlew :app:assembleRelease -PAPP_VERSION_NAME=1.4.0 -PAPP_VERSION_CODE=140`。
3. **发布到下载服务**：签名后将 APK 放到 HTTPS 下载地址，在「管理后台 → App 发版」填入相同的版本号、构建号和更新说明。后续构建号需要递增，升级包需要使用相同应用 ID 和签名。

## Release 签名（可选）

可通过环境变量、Gradle `-P` 参数或 `android/local.properties` 传入以下 4 项启用 Release 签名（不要将密钥库提交进仓库）：

- `RELEASE_STORE_FILE`
- `RELEASE_STORE_PASSWORD`
- `RELEASE_KEY_ALIAS`
- `RELEASE_KEY_PASSWORD`
