package com.naiatelier.android

import android.content.Context
import android.os.Build
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.ZipInputStream

object NodeRuntime {
    private const val TAG = "NAI-ATELIER-NODE"
    const val DEFAULT_PORT = 31800

    private val started = AtomicBoolean(false)
    private val librariesLoaded = AtomicBoolean(false)

    @Volatile
    var lastError: String? = null
        private set

    private external fun setEnv(key: String, value: String)
    private external fun setLogFile(path: String)
    private external fun startNodeWithArguments(arguments: Array<String>): Int

    fun appDir(context: Context): File = File(context.filesDir, "app")
    fun appPrevDir(context: Context): File = File(context.filesDir, "app-prev")
    fun dataDir(context: Context): File = File(context.filesDir, "data")
    fun outputsDir(context: Context): File = File(context.filesDir, "outputs")
    fun logFile(context: Context): File = File(context.filesDir, "node-startup.log")

    private fun loadLibraries(): Boolean {
        if (librariesLoaded.get()) return true
        return try {
            System.loadLibrary("c++_shared")
            System.loadLibrary("node")
            System.loadLibrary("native-lib")
            librariesLoaded.set(true)
            true
        } catch (t: Throwable) {
            lastError = "加载 Node 原生库失败 (${t.javaClass.simpleName}): ${t.message}"
            Log.e(TAG, lastError ?: "loadLibrary error", t)
            false
        }
    }

    fun readAssetText(context: Context, name: String): String? {
        return try {
            context.assets.open(name).bufferedReader(Charsets.UTF_8).use { it.readText().trim() }
        } catch (_: Throwable) {
            null
        }
    }

    fun getInstalledInfo(context: Context): JSONObject {
        val pkgInfo = context.packageManager.getPackageInfo(context.packageName, 0)
        val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pkgInfo.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            pkgInfo.versionCode.toLong()
        }
        val versionName = pkgInfo.versionName ?: "3.2.0"

        val app = appDir(context)
        val installedCommitFile = File(app, ".installed-commit")
        val installedCommit = when {
            installedCommitFile.exists() -> installedCommitFile.readText(Charsets.UTF_8).trim()
            else -> readAssetText(context, "bundle-commit.txt") ?: "dev"
        }
        val nativeHash = readAssetText(context, "native-hash.txt") ?: ""

        return JSONObject().apply {
            put("apkVersionName", versionName)
            put("apkVersionCode", versionCode)
            put("installedCommit", installedCommit)
            put("nativeHash", nativeHash)
            put("hasRollback", hasRollback(context))
        }
    }

    fun hasRollback(context: Context): Boolean {
        val prev = appPrevDir(context)
        return prev.exists() && File(prev, "android-entry.js").exists()
    }

    fun rollbackHotUpdate(context: Context): Boolean {
        val prev = appPrevDir(context)
        val current = appDir(context)
        if (!hasRollback(context)) return false
        return try {
            val failed = File(context.filesDir, "app-failed-${System.currentTimeMillis()}")
            if (current.exists()) {
                current.renameTo(failed)
            }
            val ok = prev.renameTo(current)
            if (ok) {
                failed.deleteRecursively()
                lastError = null
            } else if (failed.exists()) {
                failed.renameTo(current)
            }
            ok
        } catch (t: Throwable) {
            Log.e(TAG, "rollbackHotUpdate failed", t)
            false
        }
    }

    private fun ensureBundleExtracted(context: Context): File {
        val targetDir = appDir(context)
        val apkMarkerFile = File(targetDir, ".apk-bundle-version")
        val legacyVersionFile = File(targetDir, ".bundle-version")
        val assetVersion = readAssetText(context, "bundle-version.txt") ?: "dev"
        val installedApkBundle = when {
            apkMarkerFile.exists() -> apkMarkerFile.readText(Charsets.UTF_8).trim()
            legacyVersionFile.exists() -> legacyVersionFile.readText(Charsets.UTF_8).trim()
            else -> ""
        }

        // 仅当 APK 本身升级（内置 bundle-version 变化）或核心入口缺失时才重新解压；
        // 热更新不会修改 .apk-bundle-version，因此重启后会保留热更新后的代码。
        if (targetDir.exists() && installedApkBundle == assetVersion && File(targetDir, "android-entry.js").exists()) {
            return targetDir
        }

        if (targetDir.exists()) {
            targetDir.deleteRecursively()
        }
        targetDir.mkdirs()

        val canonicalRoot = targetDir.canonicalPath + File.separator
        context.assets.open("app-bundle.zip").use { raw ->
            ZipInputStream(raw.buffered()).use { zis ->
                var entry = zis.nextEntry
                val buffer = ByteArray(16 * 1024)
                while (entry != null) {
                    val outFile = File(targetDir, entry.name)
                    val canonicalOut = outFile.canonicalPath
                    if (!canonicalOut.startsWith(canonicalRoot)) {
                        throw SecurityException("Zip entry outside target dir: ${entry.name}")
                    }
                    if (entry.isDirectory) {
                        outFile.mkdirs()
                    } else {
                        outFile.parentFile?.mkdirs()
                        FileOutputStream(outFile).use { fos ->
                            var read: Int
                            while (zis.read(buffer).also { read = it } != -1) {
                                fos.write(buffer, 0, read)
                            }
                        }
                    }
                    zis.closeEntry()
                    entry = zis.nextEntry
                }
            }
        }

        apkMarkerFile.writeText(assetVersion, Charsets.UTF_8)
        val assetCommit = readAssetText(context, "bundle-commit.txt") ?: "dev"
        File(targetDir, ".installed-commit").writeText(assetCommit, Charsets.UTF_8)
        // APK 升级后旧热更新回滚副本已过时
        appPrevDir(context).deleteRecursively()
        return targetDir
    }

    fun startIfNeeded(context: Context, port: Int = DEFAULT_PORT) {
        if (!started.compareAndSet(false, true)) return
        lastError = null

        val appContext = context.applicationContext
        Thread({
            try {
                if (!loadLibraries()) {
                    started.set(false)
                    return@Thread
                }

                val bundleDir = ensureBundleExtracted(appContext)
                val data = dataDir(appContext).apply { mkdirs() }
                val outputs = outputsDir(appContext).apply { mkdirs() }
                val tmp = File(appContext.cacheDir, "node-tmp").apply { mkdirs() }
                val log = logFile(appContext)

                setLogFile(log.absolutePath)
                setEnv("HOST", "127.0.0.1")
                setEnv("PORT", port.toString())
                setEnv("DATA_DIR", data.absolutePath)
                setEnv("OUTPUTS_DIR", outputs.absolutePath)
                setEnv("HOME", appContext.filesDir.absolutePath)
                setEnv("TMPDIR", tmp.absolutePath)
                setEnv("NODE_ENV", "production")

                val entryScript = File(bundleDir, "android-entry.js").absolutePath
                Log.i(TAG, "Starting node entry=$entryScript port=$port")
                val exitCode = startNodeWithArguments(arrayOf("node", entryScript))
                Log.w(TAG, "Node exited with code=$exitCode")
                if (exitCode != 0 && lastError == null) {
                    lastError = "Node 进程异常退出（exitCode=$exitCode）"
                }
            } catch (t: Throwable) {
                lastError = "启动 Node 失败 (${t.javaClass.simpleName}): ${t.message}"
                Log.e(TAG, lastError ?: "start error", t)
            } finally {
                started.set(false)
            }
        }, "nai-node-runtime").apply {
            isDaemon = true
            start()
        }
    }

    fun checkHealth(port: Int = DEFAULT_PORT): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("http://127.0.0.1:$port/api/health").openConnection() as HttpURLConnection).apply {
                connectTimeout = 800
                readTimeout = 800
                requestMethod = "GET"
            }
            conn.responseCode == 200
        } catch (_: Throwable) {
            false
        } finally {
            conn?.disconnect()
        }
    }

    fun readStartupLog(context: Context): String {
        val file = logFile(context)
        if (!file.exists()) return "(暂无 node-startup.log)"
        return try {
            val text = file.readText(Charsets.UTF_8)
            if (text.length > 4000) text.takeLast(4000) else text
        } catch (t: Throwable) {
            "(读取日志失败: ${t.message})"
        }
    }
}
