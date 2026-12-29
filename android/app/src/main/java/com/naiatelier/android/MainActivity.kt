package com.naiatelier.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import kotlin.system.exitProcess

class MainActivity : AppCompatActivity() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var splashContainer: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var spinner: ProgressBar
    private lateinit var errorScroll: ScrollView
    private lateinit var errorDetailText: TextView
    private lateinit var actionRow: LinearLayout
    private lateinit var rollbackBtn: Button

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pollAttempts = 0
    private var webLoaded = false
    private val maxPollAttempts = 90 // ~36 seconds

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            // 即使拒绝通知权限，仍尝试启动本地服务
            startBackendAndWait()
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback ?: return@registerForActivityResult
            filePathCallback = null
            if (result.resultCode != RESULT_OK || result.data == null) {
                callback.onReceiveValue(null)
                return@registerForActivityResult
            }
            val data = result.data!!
            val uris = mutableListOf<Uri>()
            val clipData = data.clipData
            if (clipData != null && clipData.itemCount > 0) {
                for (i in 0 until clipData.itemCount) {
                    clipData.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
            callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    private val importZipLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            if (uri != null) {
                runBackupImport(uri)
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 默认不全屏：明确为系统状态栏、挖孔区、底部手势栏与软键盘留出安全边距
        WindowCompat.setDecorFitsSystemWindows(window, false)
        buildUi()
        applySystemBarAppearance(isLight = false, bgHex = "#131211")
        configureWebView()
        setupBackHandler()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            startBackendAndWait()
        }
    }

    override fun onDestroy() {
        mainHandler.removeCallbacksAndMessages(null)
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        super.onDestroy()
    }

    private fun buildUi() {
        val bgColor = Color.parseColor("#131211")
        val textPrimary = Color.parseColor("#F3EDE4")
        val textSecondary = Color.parseColor("#B8ADA0")
        val accentGold = Color.parseColor("#D4A373")
        val errorColor = Color.parseColor("#E57373")

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(bgColor)
        }

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            windowInsets
        }

        webView = WebView(this).apply {
            visibility = View.GONE
            setBackgroundColor(bgColor)
        }
        rootContainer.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        splashContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(48, 48, 48, 48)
            setBackgroundColor(bgColor)
        }

        val title = TextView(this).apply {
            text = "NAI ATELIER"
            textSize = 24f
            setTextColor(accentGold)
            gravity = Gravity.CENTER
        }
        splashContainer.addView(title)

        spinner = ProgressBar(this).apply {
            isIndeterminate = true
            setPadding(0, 32, 0, 24)
        }
        splashContainer.addView(spinner)

        statusText = TextView(this).apply {
            text = "正在启动本地 Node 服务…"
            textSize = 14f
            setTextColor(textSecondary)
            gravity = Gravity.CENTER
        }
        splashContainer.addView(statusText)

        errorDetailText = TextView(this).apply {
            textSize = 12f
            setTextColor(errorColor)
            setTextIsSelectable(true)
            setPadding(24, 24, 24, 24)
        }
        errorScroll = ScrollView(this).apply {
            visibility = View.GONE
            setBackgroundColor(Color.parseColor("#1E1B18"))
            addView(errorDetailText)
        }
        val scrollParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            0,
            1f,
        ).apply {
            topMargin = 24
            bottomMargin = 24
        }
        splashContainer.addView(errorScroll, scrollParams)

        actionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            visibility = View.GONE
        }
        val copyBtn = Button(this).apply {
            text = "复制日志"
            setTextColor(textPrimary)
            setOnClickListener {
                val cm = getSystemService(CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("NAI Atelier Log", errorDetailText.text))
                Toast.makeText(this@MainActivity, "已复制启动日志", Toast.LENGTH_SHORT).show()
            }
        }
        val retryBtn = Button(this).apply {
            text = "重试启动"
            setTextColor(textPrimary)
            setOnClickListener {
                startBackendAndWait()
            }
        }
        rollbackBtn = Button(this).apply {
            text = "回滚上一版"
            visibility = View.GONE
            setTextColor(accentGold)
            setOnClickListener {
                if (NodeRuntime.rollbackHotUpdate(applicationContext)) {
                    Toast.makeText(this@MainActivity, "已回滚到上一版本，正在重启…", Toast.LENGTH_SHORT).show()
                    restartApp()
                } else {
                    Toast.makeText(this@MainActivity, "没有可回滚的版本", Toast.LENGTH_SHORT).show()
                }
            }
        }
        actionRow.addView(copyBtn)
        actionRow.addView(retryBtn)
        actionRow.addView(rollbackBtn)
        splashContainer.addView(actionRow)

        rootContainer.addView(
            splashContainer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        setContentView(rootContainer)
        ViewCompat.requestApplyInsets(rootContainer)
    }

    private fun applySystemBarAppearance(isLight: Boolean, bgHex: String) {
        val color = try {
            Color.parseColor(bgHex)
        } catch (_: Throwable) {
            if (isLight) Color.parseColor("#efe7d6") else Color.parseColor("#131211")
        }
        rootContainer.setBackgroundColor(color)
        webView.setBackgroundColor(color)
        splashContainer.setBackgroundColor(color)
        @Suppress("DEPRECATION")
        window.statusBarColor = color
        @Suppress("DEPRECATION")
        window.navigationBarColor = color

        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = isLight
        controller.isAppearanceLightNavigationBars = isLight
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            loadWithOverviewMode = false
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
        }

        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host ?: ""
                if (host == "127.0.0.1" || host == "localhost") {
                    return false
                }
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Throwable) {
                    false
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?,
            ): Boolean {
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                return try {
                    val intent = params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Throwable) {
                    filePathCallback = null
                    false
                }
            }
        }

        webView.setDownloadListener(DownloadListener { url, _, contentDisposition, mimeType, _ ->
            if (url.isNullOrBlank()) return@DownloadListener
            val guessedName = guessFilenameFromUrl(url, contentDisposition)
            Thread {
                try {
                    val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                        connectTimeout = 10000
                        readTimeout = 30000
                    }
                    val bytes = conn.inputStream.use { it.readBytes() }
                    val resolvedMime = mimeType?.takeIf { it.isNotBlank() } ?: conn.contentType ?: "application/octet-stream"
                    conn.disconnect()
                    saveBytesToPublicStorage(guessedName, resolvedMime, bytes)
                } catch (t: Throwable) {
                    runOnUiThread {
                        Toast.makeText(this@MainActivity, "下载失败：${t.message}", Toast.LENGTH_SHORT).show()
                    }
                }
            }.start()
        })
    }

    private fun setupBackHandler() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webLoaded && webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        moveTaskToBack(true)
                    }
                }
            },
        )
    }

    private fun startBackendAndWait() {
        pollAttempts = 0
        spinner.visibility = View.VISIBLE
        errorScroll.visibility = View.GONE
        actionRow.visibility = View.GONE
        statusText.text = "正在启动本地 Node 服务…"
        NodeService.start(applicationContext)
        pollHealth()
    }

    private fun pollHealth() {
        val lastErr = NodeRuntime.lastError
        if (lastErr != null) {
            showStartupError(lastErr)
            return
        }

        pollAttempts += 1
        Thread {
            val ok = NodeRuntime.checkHealth(NodeRuntime.DEFAULT_PORT)
            runOnUiThread {
                if (ok) {
                    webLoaded = true
                    splashContainer.visibility = View.GONE
                    webView.visibility = View.VISIBLE
                    ViewCompat.requestApplyInsets(rootContainer)
                    webView.loadUrl("http://127.0.0.1:${NodeRuntime.DEFAULT_PORT}")
                } else if (pollAttempts >= maxPollAttempts) {
                    val err = NodeRuntime.lastError ?: "等待本地服务 /api/health 超时（${pollAttempts * 400 / 1000}s）"
                    showStartupError(err)
                } else {
                    statusText.text = "正在初始化工作台… (${pollAttempts * 400 / 1000}s)"
                    mainHandler.postDelayed({ pollHealth() }, 400)
                }
            }
        }.start()
    }

    private fun showStartupError(message: String) {
        spinner.visibility = View.GONE
        statusText.text = "启动失败，请复制日志反馈"
        val logText = NodeRuntime.readStartupLog(applicationContext)
        val deviceInfo = "Device: ${Build.MANUFACTURER} ${Build.MODEL} | Android ${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT})"
        errorDetailText.text = "$deviceInfo\nError: $message\n\n--- node-startup.log ---\n$logText"
        errorScroll.visibility = View.VISIBLE
        rollbackBtn.visibility = if (NodeRuntime.hasRollback(applicationContext)) View.VISIBLE else View.GONE
        actionRow.visibility = View.VISIBLE
    }

    private fun guessFilenameFromUrl(url: String, contentDisposition: String?): String {
        if (!contentDisposition.isNullOrBlank()) {
            val match = Regex("""filename="?([^";]+)"?""", RegexOption.IGNORE_CASE).find(contentDisposition)
            if (match != null) return match.groupValues[1]
        }
        val clean = Uri.parse(url).lastPathSegment
        if (!clean.isNullOrBlank()) return clean
        return "nai-atelier-${System.currentTimeMillis()}.png"
    }

    private fun saveBytesToPublicStorage(filename: String, mimeType: String, bytes: ByteArray) {
        val safeName = filename.replace(Regex("""[\\/:*?"<>|]"""), "_").ifBlank { "nai-atelier-file" }
        val isImage = mimeType.startsWith("image/", ignoreCase = true) ||
            safeName.endsWith(".png", true) ||
            safeName.endsWith(".jpg", true) ||
            safeName.endsWith(".jpeg", true) ||
            safeName.endsWith(".webp", true)

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val resolver = contentResolver
                val collection = if (isImage) {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                } else {
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI
                }
                val relativePath = if (isImage) {
                    "${Environment.DIRECTORY_PICTURES}/NAI-Atelier"
                } else {
                    "${Environment.DIRECTORY_DOWNLOADS}/NAI-Atelier"
                }
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                }
                val uri = resolver.insert(collection, values)
                    ?: throw IllegalStateException("MediaStore insert returned null")
                resolver.openOutputStream(uri)?.use { it.write(bytes) }
                    ?: throw IllegalStateException("无法打开输出流")
            } else {
                val baseDir = if (isImage) {
                    File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES), "NAI-Atelier")
                } else {
                    File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "NAI-Atelier")
                }
                baseDir.mkdirs()
                FileOutputStream(File(baseDir, safeName)).use { it.write(bytes) }
            }

            runOnUiThread {
                val label = if (isImage) "已保存到相册 NAI-Atelier：$safeName" else "已保存到下载 NAI-Atelier：$safeName"
                Toast.makeText(this@MainActivity, label, Toast.LENGTH_SHORT).show()
            }
        } catch (t: Throwable) {
            runOnUiThread {
                Toast.makeText(this@MainActivity, "保存失败：${t.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    /**
     * 解析备份 ZIP 中的相对路径，返回 Pair(bucket, relativePath)。
     * 支持根目录直接为 `data/...`、`outputs/...`，也支持外层套了一层目录如 `nai-atelier/data/...`。
     */
    private fun extractBackupTarget(rawName: String): Pair<String, String>? {
        val normalized = rawName.replace('\\', '/').trimStart('/')
        if (normalized.isEmpty() || normalized.contains("..")) return null
        val lower = normalized.lowercase(Locale.ROOT)
        if (lower.contains("node_modules/") || lower.contains("/.git/") || lower.startsWith(".git/") || lower.endsWith(".log")) {
            return null
        }

        val dataIdx = if (lower.startsWith("data/")) 0 else lower.indexOf("/data/").let { if (it >= 0) it + 1 else -1 }
        if (dataIdx >= 0) {
            val rel = normalized.substring(dataIdx + "data/".length)
            if (rel.isEmpty() || rel.equals("jobs.json", ignoreCase = true)) return null
            return Pair("data", rel)
        }

        val outIdx = if (lower.startsWith("outputs/")) 0 else lower.indexOf("/outputs/").let { if (it >= 0) it + 1 else -1 }
        if (outIdx >= 0) {
            val rel = normalized.substring(outIdx + "outputs/".length)
            if (rel.isEmpty()) return null
            return Pair("outputs", rel)
        }

        return null
    }

    private fun runBackupImport(uri: Uri) {
        Toast.makeText(this, "正在解析并导入备份包，请稍候…", Toast.LENGTH_SHORT).show()
        Thread {
            val dataRoot = NodeRuntime.dataDir(applicationContext).apply { mkdirs() }
            val outputsRoot = NodeRuntime.outputsDir(applicationContext).apply { mkdirs() }
            var dataCount = 0
            var outputsCount = 0
            var backedUp = false

            try {
                // 先检查是否存在有效 data/ 或 outputs/ 条目，避免空包触发备份
                val inputStream = contentResolver.openInputStream(uri)
                    ?: throw IllegalStateException("无法读取所选 ZIP 文件")

                val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
                val backupDir = File(filesDir, "data-backup-$stamp")

                ZipInputStream(BufferedInputStream(inputStream)).use { zis ->
                    var entry: ZipEntry? = zis.nextEntry
                    val buffer = ByteArray(32 * 1024)
                    while (entry != null) {
                        val target = extractBackupTarget(entry.name)
                        if (target != null && !entry.isDirectory) {
                            val (bucket, rel) = target
                            if (!backedUp && bucket == "data" && dataRoot.listFiles()?.isNotEmpty() == true) {
                                dataRoot.copyRecursively(backupDir, overwrite = true)
                                backedUp = true
                            }
                            val baseDir = if (bucket == "data") dataRoot else outputsRoot
                            val canonicalBase = baseDir.canonicalPath + File.separator
                            val outFile = File(baseDir, rel)
                            if (!outFile.canonicalPath.startsWith(canonicalBase)) {
                                throw SecurityException("非法路径：${entry.name}")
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
                            if (bucket == "data") dataCount += 1 else outputsCount += 1
                        }
                        zis.closeEntry()
                        entry = zis.nextEntry
                    }
                }

                runOnUiThread {
                    if (dataCount == 0 && outputsCount == 0) {
                        Toast.makeText(
                            this@MainActivity,
                            "未在 ZIP 中找到 data/ 或 outputs/ 目录，请确认备份格式",
                            Toast.LENGTH_LONG,
                        ).show()
                        return@runOnUiThread
                    }
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("备份导入完成")
                        .setMessage("已导入 data 文件 $dataCount 个、outputs 文件 $outputsCount 个。\n需要重启应用以重新加载新数据。")
                        .setCancelable(false)
                        .setPositiveButton("立即重启生效") { _, _ ->
                            restartApp()
                        }
                        .setNegativeButton("稍后手动重启", null)
                        .show()
                }
            } catch (t: Throwable) {
                runOnUiThread {
                    Toast.makeText(this@MainActivity, "导入失败：${t.message}", Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    private fun runBackupExport() {
        Toast.makeText(this, "正在打包 data/ 与 outputs/，请稍候…", Toast.LENGTH_SHORT).show()
        Thread {
            val stamp = SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(Date())
            val filename = "nai-atelier-backup-$stamp.zip"
            val dataRoot = NodeRuntime.dataDir(applicationContext)
            val outputsRoot = NodeRuntime.outputsDir(applicationContext)

            fun writeZipTo(output: OutputStream): Int {
                var count = 0
                val buffer = ByteArray(32 * 1024)
                ZipOutputStream(BufferedOutputStream(output)).use { zos ->
                    fun addTree(root: File, prefix: String) {
                        if (!root.exists()) return
                        root.walkTopDown().filter { it.isFile }.forEach { file ->
                            val rel = file.relativeTo(root).path.replace(File.separatorChar, '/')
                            if (prefix == "data" && rel.equals("jobs.json", ignoreCase = true)) return@forEach
                            zos.putNextEntry(ZipEntry("$prefix/$rel"))
                            FileInputStream(file).use { fis ->
                                var read: Int
                                while (fis.read(buffer).also { read = it } != -1) {
                                    zos.write(buffer, 0, read)
                                }
                            }
                            zos.closeEntry()
                            count += 1
                        }
                    }
                    addTree(dataRoot, "data")
                    addTree(outputsRoot, "outputs")
                }
                return count
            }

            try {
                val count: Int
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME, filename)
                        put(MediaStore.MediaColumns.MIME_TYPE, "application/zip")
                        put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/NAI-Atelier")
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("无法创建导出文件")
                    count = contentResolver.openOutputStream(uri)?.use { writeZipTo(it) }
                        ?: throw IllegalStateException("无法打开导出流")
                } else {
                    val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "NAI-Atelier")
                    dir.mkdirs()
                    count = FileOutputStream(File(dir, filename)).use { writeZipTo(it) }
                }

                runOnUiThread {
                    Toast.makeText(
                        this@MainActivity,
                        "已导出 $count 个文件到下载 NAI-Atelier/$filename",
                        Toast.LENGTH_LONG,
                    ).show()
                }
            } catch (t: Throwable) {
                runOnUiThread {
                    Toast.makeText(this@MainActivity, "导出失败：${t.message}", Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    private fun restartApp() {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        }
        if (launchIntent != null) {
            startActivity(launchIntent)
        }
        stopService(Intent(this, NodeService::class.java))
        finishAffinity()
        exitProcess(0)
    }

    private fun emitUpdateEvent(payload: JSONObject) {
        val safeJson = JSONObject.quote(payload.toString())
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.__onAndroidUpdateEvent && window.__onAndroidUpdateEvent(JSON.parse($safeJson));",
                    null,
                )
            }
        }
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun saveBase64File(filename: String, mimeType: String, base64Data: String) {
            Thread {
                try {
                    val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                    saveBytesToPublicStorage(filename, mimeType.ifBlank { "application/octet-stream" }, bytes)
                } catch (t: Throwable) {
                    runOnUiThread {
                        Toast.makeText(this@MainActivity, "解码保存失败：${t.message}", Toast.LENGTH_LONG).show()
                    }
                }
            }.start()
        }

        @JavascriptInterface
        fun setSystemBarTheme(isLight: Boolean, bgHex: String) {
            runOnUiThread {
                applySystemBarAppearance(isLight, bgHex)
            }
        }

        @JavascriptInterface
        fun importBackupZip() {
            runOnUiThread {
                importZipLauncher.launch(arrayOf("application/zip", "application/x-zip-compressed", "application/octet-stream"))
            }
        }

        @JavascriptInterface
        fun exportBackupZip() {
            runOnUiThread {
                runBackupExport()
            }
        }

        @JavascriptInterface
        fun getAppUpdateInfo(): String {
            return NodeRuntime.getInstalledInfo(applicationContext).toString()
        }

        @JavascriptInterface
        fun checkGitHubUpdates() {
            Thread {
                try {
                    val info = GitHubUpdater.checkUpdates(applicationContext)
                    emitUpdateEvent(JSONObject().apply {
                        put("type", "check_result")
                        put("data", info)
                    })
                } catch (t: Throwable) {
                    emitUpdateEvent(JSONObject().apply {
                        put("type", "error")
                        put("stage", "check")
                        put("message", t.message ?: "检查更新失败")
                    })
                }
            }.start()
        }

        @JavascriptInterface
        fun applyHotUpdate(targetSha: String) {
            Thread {
                try {
                    val result = GitHubUpdater.applyHotUpdate(applicationContext, targetSha) { pct, msg ->
                        emitUpdateEvent(JSONObject().apply {
                            put("type", "progress")
                            put("stage", "hot")
                            put("percent", pct)
                            put("message", msg)
                        })
                    }
                    emitUpdateEvent(JSONObject().apply {
                        put("type", "hot_done")
                        put("data", result)
                    })
                } catch (t: Throwable) {
                    emitUpdateEvent(JSONObject().apply {
                        put("type", "error")
                        put("stage", "hot")
                        put("message", t.message ?: "热更新失败")
                    })
                }
            }.start()
        }

        @JavascriptInterface
        fun downloadAndInstallApk(apkUrl: String) {
            Thread {
                try {
                    GitHubUpdater.downloadAndPromptInstallApk(this@MainActivity, apkUrl) { pct, msg ->
                        emitUpdateEvent(JSONObject().apply {
                            put("type", "progress")
                            put("stage", "apk")
                            put("percent", pct)
                            put("message", msg)
                        })
                    }
                    emitUpdateEvent(JSONObject().apply {
                        put("type", "apk_ready")
                    })
                } catch (t: Throwable) {
                    emitUpdateEvent(JSONObject().apply {
                        put("type", "error")
                        put("stage", "apk")
                        put("message", t.message ?: "APK 下载失败")
                    })
                }
            }.start()
        }

        @JavascriptInterface
        fun restartAppNow() {
            runOnUiThread {
                restartApp()
            }
        }
    }
}
