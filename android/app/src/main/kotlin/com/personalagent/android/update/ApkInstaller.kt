package com.personalagent.android.update

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.personalagent.core.network.ApkDownloadTarget
import com.personalagent.core.network.ApkVerificationResult
import java.io.File
import java.security.MessageDigest

object ApkInstaller {
    private const val APK_MIME_TYPE = "application/vnd.android.package-archive"

    fun canRequestPackageInstalls(context: Context): Boolean = runCatching {
        context.packageManager.canRequestPackageInstalls()
    }.getOrDefault(false)

    fun openInstallPermissionSettings(context: Context): Boolean = runCatching {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
            data = Uri.parse("package:${context.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        true
    }.getOrDefault(false)

    fun launchSystemInstaller(context: Context, apkFile: File): Boolean = runCatching {
        if (!apkFile.isFile || apkFile.length() <= 0L) return false
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile,
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, APK_MIME_TYPE)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        true
    }.getOrDefault(false)

    fun verifyApk(
        context: Context,
        apkFile: File,
        target: ApkDownloadTarget,
        currentInstalledVersionCode: Int,
    ): ApkVerificationResult {
        val pm = context.packageManager
        val flags = signatureFlags()
        val archiveInfo = runCatching {
            getArchiveInfo(pm, apkFile.absolutePath, flags)
        }.getOrNull() ?: return ApkVerificationResult(
            ok = false,
            errorCode = "APK_PARSE_FAILED",
            errorMessage = "安装包已损坏或无法解析，请重新下载。",
        )

        if (archiveInfo.packageName != context.packageName) {
            return ApkVerificationResult(
                ok = false,
                errorCode = "APK_PACKAGE_MISMATCH",
                errorMessage = "安装包与当前应用不匹配，已拒绝安装。",
            )
        }

        val archiveVersionCode = PackageInfoCompat.getLongVersionCode(archiveInfo)
        if (archiveVersionCode <= currentInstalledVersionCode.toLong()) {
            return ApkVerificationResult(
                ok = false,
                errorCode = "APK_VERSION_TOO_LOW",
                errorMessage = "安装包版本不高于当前版本，无法更新。",
            )
        }
        if (archiveVersionCode != target.versionCode.toLong()) {
            return ApkVerificationResult(
                ok = false,
                errorCode = "APK_VERSION_MISMATCH",
                errorMessage = "安装包构建号与发布信息不一致（期望 ${target.versionCode}，实际 $archiveVersionCode）。",
            )
        }

        val currentCerts = runCatching {
            extractCertDigests(getInstalledInfo(pm, context.packageName, flags))
        }.getOrDefault(emptySet())
        val archiveCerts = extractCertDigests(archiveInfo)
        if (currentCerts.isNotEmpty() && archiveCerts.isNotEmpty() && currentCerts.intersect(archiveCerts).isEmpty()) {
            return ApkVerificationResult(
                ok = false,
                errorCode = "APK_SIGNATURE_MISMATCH",
                errorMessage = "安装包签名与当前应用不一致，无法覆盖安装。",
            )
        }

        return ApkVerificationResult(ok = true)
    }

    @Suppress("DEPRECATION")
    private fun signatureFlags(): Int = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        PackageManager.GET_SIGNING_CERTIFICATES
    } else {
        PackageManager.GET_SIGNATURES
    }

    @Suppress("DEPRECATION")
    private fun getArchiveInfo(pm: PackageManager, path: String, flags: Int): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            pm.getPackageArchiveInfo(path, flags)
        }

    @Suppress("DEPRECATION")
    private fun getInstalledInfo(pm: PackageManager, packageName: String, flags: Int): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            pm.getPackageInfo(packageName, flags)
        }

    @Suppress("DEPRECATION")
    private fun extractCertDigests(info: PackageInfo?): Set<String> {
        if (info == null) return emptySet()
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return emptySet()
            if (signingInfo.hasMultipleSigners()) {
                signingInfo.apkContentsSigners
            } else {
                signingInfo.signingCertificateHistory
            }
        } else {
            info.signatures
        } ?: return emptySet()

        return signatures.mapTo(mutableSetOf()) { sig ->
            val digest = MessageDigest.getInstance("SHA-256").digest(sig.toByteArray())
            digest.joinToString("") { "%02x".format(it) }
        }
    }
}
