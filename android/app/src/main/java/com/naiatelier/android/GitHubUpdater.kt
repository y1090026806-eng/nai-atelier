package com.naiatelier.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipInputStream

object GitHubUpdater {
    const val REPO = "y1090026806-eng/nai-atelier"
    const val BRANCH = "main"
    const val RELEASE_TAG = "android-latest"

    private const val USER_AGENT = "NAI-Atelier-Android-Updater/3.2"

    private fun httpGetString(url: String, timeoutMs: Int = 12000): String {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept", "application/vnd.github+json")
        }
        try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code: ${text.take(180)}")
            }
            return text
        } finally {
            conn.disconnect()
        }
    }

    fun checkUpdates(context: Context): JSONObject {
        val local = NodeRuntime.getInstalledInfo(context)
        val localCommit = local.optString("installedCommit", "")
        val localVersionCode = local.optLong("apkVersionCode", 0)
        val localNativeHash = local.optString("nativeHash", "")

        var remoteCommit = ""
        var remoteCommitMsg = ""
        var remoteCommitDate = ""
        try {
            val commitJson = JSONObject(httpGetString("https://api.github.com/repos/$REPO/commits/$BRANCH"))
            remoteCommit = commitJson.optString("sha", "")
            val commitObj = commitJson.optJSONObject("commit")
            remoteCommitMsg = commitObj?.optString("message", "")?.lineSequence()?.firstOrNull() ?: ""
            remoteCommitDate = commitObj?.optJSONObject("committer")?.optString("date", "") ?: ""
        } catch (t: Throwable) {
            throw IllegalStateException("无法连接 GitHub 检查提交：${t.message}")
        }

        var releaseManifest: JSONObject? = null
        var apkUrl = ""
        var apkSize = 0L
        var remoteVersionCode = 0L
        var remoteVersionName = ""
        var remoteNativeHash = ""
        var releaseError = ""

        try {
            val releaseJson = JSONObject(
                httpGetString("https://api.github.com/repos/$REPO/releases/tags/$RELEASE_TAG"),
            )
            val assets = releaseJson.optJSONArray("assets")
            var manifestUrl = ""
            if (assets != null) {
                for (i in 0 until assets.length()) {
                    val asset = assets.optJSONObject(i) ?: continue
                    val name = asset.optString("name", "")
                    if (name == "update-manifest.json") {
                        manifestUrl = asset.optString("browser_download_url", "")
                    } else if (name.endsWith(".apk", ignoreCase = true)) {
                        apkUrl = asset.optString("browser_download_url", "")
                        apkSize = asset.optLong("size", 0)
                    }
                }
            }
            if (manifestUrl.isNotBlank()) {
                val raw = httpGetString(manifestUrl)
                releaseManifest = JSONObject(raw)
                remoteVersionCode = releaseManifest.optLong("versionCode", 0)
                remoteVersionName = releaseManifest.optString("version", "")
                remoteNativeHash = releaseManifest.optString("nativeHash", "")
                if (apkUrl.isBlank()) {
                    apkUrl = releaseManifest.optString("apkUrl", "")
                }
                if (apkSize == 0L) {
                    apkSize = releaseManifest.optLong("apkSize", 0)
                }
            }
        } catch (t: Throwable) {
            releaseError = t.message ?: ""
        }

        val hasHotUpdate = remoteCommit.isNotBlank() &&
            localCommit.isNotBlank() &&
            !remoteCommit.equals(localCommit, ignoreCase = true)

        val hasApkUpdate = apkUrl.isNotBlank() && (
            remoteVersionCode > localVersionCode ||
                (remoteNativeHash.isNotBlank() && localNativeHash.isNotBlank() && remoteNativeHash != localNativeHash)
            )

        return JSONObject().apply {
            put("local", local)
            put("remoteCommit", remoteCommit)
            put("remoteCommitShort", remoteCommit.take(7))
            put("remoteCommitMessage", remoteCommitMsg)
            put("remoteCommitDate", remoteCommitDate)
            put("hasHotUpdate", hasHotUpdate)
            put("hasApkUpdate", hasApkUpdate)
            put("remoteVersionCode", remoteVersionCode)
            put("remoteVersionName", remoteVersionName)
            put("remoteNativeHash", remoteNativeHash)
            put("apkUrl", apkUrl)
            put("apkSize", apkSize)
            put("releaseError", releaseError)
            put("needsApkUpgrade", hasApkUpdate && remoteNativeHash.isNotBlank() && localNativeHash.isNotBlank() && remoteNativeHash != localNativeHash)
        }
    }

    private fun extractDependenciesJson(pkgFile: File): String {
        if (!pkgFile.exists()) return "{}"
        return try {
            val obj = JSONObject(pkgFile.readText(Charsets.UTF_8))
            val deps = obj.optJSONObject("dependencies") ?: JSONObject()
            val keys = mutableListOf<String>()
            val it = deps.keys()
            while (it.hasNext()) keys.add(it.next())
            keys.sort()
            val sorted = JSONObject()
            for (k in keys) sorted.put(k, deps.optString(k))
            sorted.toString()
        } catch (_: Throwable) {
            "{}"
        }
    }

    private fun shouldExtractForHotUpdate(relPath: String): Boolean {
        if (relPath == "server.js" || relPath == "package.json") return true
        return relPath.startsWith("lib/") ||
            relPath.startsWith("routes/") ||
            relPath.startsWith("public/")
    }

    fun applyHotUpdate(
        context: Context,
        targetSha: String,
        onProgress: (percent: Int, message: String) -> Unit,
    ): JSONObject {
        val zipUrl = "https://github.com/$REPO/archive/refs/heads/$BRANCH.zip"
        val cacheDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val tmpZip = File(cacheDir, "main-hot-update.zip")
        val staging = File(context.filesDir, "app-staging")
        val current = NodeRuntime.appDir(context)
        val prev = NodeRuntime.appPrevDir(context)

        try {
            onProgress(5, "正在下载 GitHub 最新代码包…")
            downloadFile(zipUrl, tmpZip) { pct, _, _ ->
                // main.zip 通常很小（~400-900KB），GitHub 可能不返回 Content-Length
                val mapped = if (pct in 0..100) 5 + (pct * 45 / 100) else 30
                onProgress(mapped, "正在下载最新代码…")
            }

            onProgress(55, "正在解压并校验代码文件…")
            if (staging.exists()) staging.deleteRecursively()
            staging.mkdirs()
            val canonicalStaging = staging.canonicalPath + File.separator
            var extractedFiles = 0

            ZipInputStream(BufferedInputStream(tmpZip.inputStream())).use { zis ->
                var entry = zis.nextEntry
                val buffer = ByteArray(32 * 1024)
                while (entry != null) {
                    val normalized = entry.name.replace('\\', '/')
                    val slashIdx = normalized.indexOf('/')
                    if (!entry.isDirectory && slashIdx > 0) {
                        val rel = normalized.substring(slashIdx + 1)
                        if (shouldExtractForHotUpdate(rel)) {
                            val outFile = File(staging, rel)
                            if (!outFile.canonicalPath.startsWith(canonicalStaging)) {
                                throw SecurityException("非法文件路径：$rel")
                            }
                            outFile.parentFile?.mkdirs()
                            FileOutputStream(outFile).use { fos ->
                                BufferedOutputStream(fos).use { bos ->
                                    var read: Int
                                    while (zis.read(buffer).also { read = it } != -1) {
                                        bos.write(buffer, 0, read)
                                    }
                                }
                            }
                            extractedFiles += 1
                        }
                    }
                    zis.closeEntry()
                    entry = zis.nextEntry
                }
            }

            if (extractedFiles == 0 || !File(staging, "server.js").exists()) {
                throw IllegalStateException("下载的代码包内容不完整（未找到 server.js）")
            }

            val oldDeps = extractDependenciesJson(File(current, "package.json"))
            val newDeps = extractDependenciesJson(File(staging, "package.json"))
            if (oldDeps != newDeps) {
                throw IllegalStateException("检测到生产依赖发生变化，请使用「下载并安装新版 APK」完成升级")
            }

            onProgress(78, "正在复用本地运行时依赖…")
            val oldNodeModules = File(current, "node_modules")
            if (oldNodeModules.exists()) {
                oldNodeModules.copyRecursively(File(staging, "node_modules"), overwrite = true)
            }
            for (keepFile in listOf("android-entry.js", ".apk-bundle-version")) {
                val src = File(current, keepFile)
                if (src.exists()) {
                    src.copyTo(File(staging, keepFile), overwrite = true)
                }
            }
            val commitToWrite = targetSha.trim().ifBlank { "main" }
            File(staging, ".installed-commit").writeText(commitToWrite, Charsets.UTF_8)

            onProgress(92, "正在原子切换应用代码…")
            if (prev.exists()) prev.deleteRecursively()
            if (current.exists() && !current.renameTo(prev)) {
                throw IllegalStateException("无法备份当前运行目录")
            }
            if (!staging.renameTo(current)) {
                if (prev.exists()) prev.renameTo(current)
                throw IllegalStateException("无法切换到新版本目录")
            }

            onProgress(100, "热更新完成，请重启应用生效")
            return JSONObject().apply {
                put("ok", true)
                put("extractedFiles", extractedFiles)
                put("installedCommit", commitToWrite)
            }
        } finally {
            tmpZip.delete()
            if (staging.exists()) staging.deleteRecursively()
        }
    }

    private fun downloadFile(
        url: String,
        dest: File,
        onProgress: (percent: Int, downloaded: Long, total: Long) -> Unit,
    ) {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15000
            readTimeout = 60000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", USER_AGENT)
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("下载失败（HTTP $code）")
            }
            val total = conn.contentLengthLong
            var downloaded = 0L
            var lastPercent = -1
            conn.inputStream.use { input ->
                FileOutputStream(dest).use { fos ->
                    BufferedOutputStream(fos).use { out ->
                        val buffer = ByteArray(32 * 1024)
                        var read: Int
                        while (input.read(buffer).also { read = it } != -1) {
                            out.write(buffer, 0, read)
                            downloaded += read
                            if (total > 0) {
                                val pct = ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                                if (pct != lastPercent) {
                                    lastPercent = pct
                                    onProgress(pct, downloaded, total)
                                }
                            }
                        }
                    }
                }
            }
        } finally {
            conn.disconnect()
        }
    }

    fun downloadAndPromptInstallApk(
        activity: Activity,
        apkUrl: String,
        onProgress: (percent: Int, message: String) -> Unit,
    ): JSONObject {
        if (apkUrl.isBlank()) {
            throw IllegalStateException("未找到可用的 APK 下载地址")
        }
        val updatesDir = File(activity.cacheDir, "updates").apply { mkdirs() }
        val apkFile = File(updatesDir, "nai-atelier-update.apk")
        if (apkFile.exists()) apkFile.delete()

        onProgress(0, "正在下载新版 APK…")
        downloadFile(apkUrl, apkFile) { pct, done, total ->
            val mbDone = String.format("%.1f", done / 1024.0 / 1024.0)
            val mbTotal = if (total > 0) String.format("%.1f", total / 1024.0 / 1024.0) else "?"
            onProgress(pct, "正在下载新版 APK… $pct% ($mbDone / $mbTotal MB)")
        }
        onProgress(100, "下载完成，正在打开系统安装器…")

        activity.runOnUiThread {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
                val permIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}"),
                )
                activity.startActivity(permIntent)
                onProgress(100, "请先在系统设置中允许本应用安装未知来源应用，然后再次点击安装")
                return@runOnUiThread
            }
            val uri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.fileprovider",
                apkFile,
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(installIntent)
        }

        return JSONObject().apply {
            put("ok", true)
            put("apkPath", apkFile.absolutePath)
        }
    }
}
