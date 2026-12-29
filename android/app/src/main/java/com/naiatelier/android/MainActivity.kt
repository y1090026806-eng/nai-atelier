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
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildUi()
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
        val bgColor = Color.parseColor("#141210")
        val textPrimary = Color.parseColor("#F3EDE4")
        val textSecondary = Color.parseColor("#B8ADA0")
        val accentGold = Color.parseColor("#D4A373")
        val errorColor = Color.parseColor("#E57373")

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(bgColor)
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
        actionRow.addView(copyBtn)
        actionRow.addView(retryBtn)
        splashContainer.addView(actionRow)

        rootContainer.addView(
            splashContainer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        setContentView(rootContainer)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            loadWithOverviewMode = true
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            setSupportZoom(true)
            builtInZoomControls = true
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
    }
}
