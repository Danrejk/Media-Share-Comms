package com.fra.mediasharecomms

import android.app.Activity
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebChromeClient
import org.json.JSONObject
import java.lang.ref.WeakReference

class MainActivity : BridgeActivity() {
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val photoPickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val callback = fileChooserCallback
        fileChooserCallback = null
        if (callback == null) return@registerForActivityResult
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data!!
        val uris = mutableListOf<Uri>()
        val clip = data.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }
        callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        isActivityAlive = true
        registerPlugin(RadioBridgePlugin::class.java)
        super.onCreate(savedInstanceState)
        volumeControlStream = AudioManager.STREAM_NOTIFICATION
        activityRef = WeakReference(this)
        configureWebView()
        handleShareIntent(intent)
        handlePreviewIntent(intent)
        // Make-before-break handoff: keep HeadlessRadioHost connected until
        // MainActivity's JS reports ready via updateRadioService (with a 6s fallback).
        Handler(Looper.getMainLooper()).postDelayed({
            if (isActivityAlive) {
                RadioForegroundService.stopHeadlessHost()
            }
        }, 6_000L)
    }

    override fun onDestroy() {
        isActivityResumed = false
        isActivityAlive = false
        if (activityRef?.get() === this) {
            activityRef = null
        }
        val shouldKeepHeadless =
            RadioForegroundService.isRunning &&
                RadioForegroundService.currentState.mode != RadioMode.OFF
        super.onDestroy()
        if (shouldKeepHeadless) {
            RadioForegroundService.startHeadlessHostIfNeeded(applicationContext)
        }
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (DeviceHelpers.shouldTrimWebViewCaches(level)) {
            runOnUiThread {
                runCatching { bridge?.webView?.clearCache(false) }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleShareIntent(intent)
        handlePreviewIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        isActivityResumed = true
        val granted = DeviceHelpers.canDrawOverlays(this)
        val payload = JSONObject()
            .put("type", "overlay_permission_changed")
            .put("granted", granted)
            .toString()
        RadioBridgePlugin.emitRawEvent("radio:action", payload)
        val screenPayload = JSONObject()
            .put("type", "screen_state_changed")
            .put("interactive", DeviceHelpers.isScreenUnlockedAndInteractive(this))
            .toString()
        RadioBridgePlugin.emitRawEvent("radio:action", screenPayload)
    }

    override fun onPause() {
        isActivityResumed = false
        super.onPause()
        // Keep the main WebView alive while the Zello-style Foreground Service is running
        // so WebSocket sync, live PTT audio, and overlay event routing stay uninterrupted.
        if (RadioForegroundService.isRunning) {
            bridge?.webView?.onResume()
            bridge?.webView?.resumeTimers()
        }
    }

    override fun onStop() {
        super.onStop()
        if (RadioForegroundService.isRunning) {
            bridge?.webView?.onResume()
            bridge?.webView?.resumeTimers()
        }
    }

    private fun configureWebView() {
        val currentBridge = bridge ?: return
        val webView = currentBridge.webView ?: return
        webView.settings.apply {
            mediaPlaybackRequiresUserGesture = false
            domStorageEnabled = true
            javaScriptEnabled = true
        }
        webView.webChromeClient = object : BridgeWebChromeClient(currentBridge) {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    request.grant(request.resources)
                }
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: WebChromeClient.FileChooserParams,
            ): Boolean {
                val acceptTypes = fileChooserParams.acceptTypes
                    .map { it.trim().lowercase() }
                    .filter { it.isNotEmpty() }
                val wantsVisualMediaOnly = acceptTypes.isNotEmpty() &&
                    acceptTypes.any { it.startsWith("image/") || it.startsWith("video/") } &&
                    acceptTypes.none { it.startsWith("audio/") || it == "*/*" }

                if (!wantsVisualMediaOnly) {
                    return super.onShowFileChooser(webView, filePathCallback, fileChooserParams)
                }

                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback

                val allowMultiple = fileChooserParams.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
                val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    Intent(MediaStore.ACTION_PICK_IMAGES).apply {
                        if (allowMultiple) {
                            putExtra(
                                MediaStore.EXTRA_PICK_IMAGES_MAX,
                                MediaStore.getPickImagesMaxLimit().coerceAtMost(10),
                            )
                        }
                    }
                } else {
                    Intent(Intent.ACTION_GET_CONTENT).apply {
                        type = "*/*"
                        addCategory(Intent.CATEGORY_OPENABLE)
                        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                    }
                }

                return try {
                    photoPickerLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    super.onShowFileChooser(webView, filePathCallback, fileChooserParams)
                }
            }
        }
    }

    private fun handleShareIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val snapshot = Intent(intent)
        intent.removeExtra(Intent.EXTRA_STREAM)
        intent.removeExtra(Intent.EXTRA_TEXT)
        intent.action = null
        Thread {
            val shareJson = ShareIntentParser.parseSendIntent(applicationContext, snapshot)
            if (shareJson != null) {
                RadioBridgePlugin.emitShareIntent(shareJson)
            }
        }.apply {
            isDaemon = true
            start()
        }
    }

    private fun handlePreviewIntent(intent: Intent?) {
        val raw = intent?.getStringExtra(RadioNotificationBuilder.EXTRA_PREVIEW_PAYLOAD)
        if (raw.isNullOrBlank()) return
        intent.removeExtra(RadioNotificationBuilder.EXTRA_PREVIEW_PAYLOAD)
        RadioBridgePlugin.emitPreviewIntent(raw)
    }

    companion object {
        @Volatile
        private var activityRef: WeakReference<MainActivity>? = null

        @Volatile
        var isActivityResumed: Boolean = false
            private set

        @Volatile
        var isActivityAlive: Boolean = false
            private set

        fun ensureWebViewTimersActive() {
            if (!RadioForegroundService.isRunning || isActivityResumed) return
            val activity = activityRef?.get() ?: return
            activity.runOnUiThread {
                if (RadioForegroundService.isRunning && !isActivityResumed && !activity.isFinishing && !activity.isDestroyed) {
                    activity.bridge?.webView?.onResume()
                    activity.bridge?.webView?.resumeTimers()
                }
            }
        }
    }
}
