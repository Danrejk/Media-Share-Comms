package com.fra.mediasharecomms

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.IOException

/**
 * Offscreen WebView hosted inside [RadioForegroundService] when [MainActivity]
 * is swiped away from Recents so WebSocket sync, silent notifications, HUD
 * overlays, and notification-stream audio stay alive uninterrupted.
 */
class HeadlessRadioHost(private val context: Context) {
    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    var webView: WebView? = null
        private set

    fun start() {
        runOnMain {
            if (webView != null) {
                webView?.onResume()
                webView?.resumeTimers()
                return@runOnMain
            }
            try {
                val wv = createHeadlessWebView(context.applicationContext)
                webView = wv
                wv.onResume()
                wv.resumeTimers()
                Log.i(TAG, "Started headless background radio WebView")
            } catch (err: Exception) {
                Log.e(TAG, "Failed to start headless radio WebView", err)
            }
        }
    }

    fun ensureActive() {
        runOnMain {
            webView?.let {
                it.onResume()
                it.resumeTimers()
            }
        }
    }

    fun stop() {
        runOnMain {
            val view = webView ?: return@runOnMain
            webView = null
            runCatching { view.stopLoading() }
            runCatching { view.onPause() }
            runCatching { view.removeJavascriptInterface("__MSC_BG_RADIO__") }
            runCatching { view.loadUrl("about:blank") }
            runCatching { view.clearHistory() }
            runCatching { view.destroy() }
            Log.i(TAG, "Stopped headless background radio WebView")
        }
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createHeadlessWebView(appContext: Context): WebView {
        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain("localhost")
            .addPathHandler("/") { path -> servePublicAsset(appContext, path) }
            .build()

        return WebView(appContext).apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true)
            }
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
            }
            addJavascriptInterface(BgRadioJsBridge(appContext), "__MSC_BG_RADIO__")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    if (request.url.host == "localhost") {
                        return assetLoader.shouldInterceptRequest(request.url)
                    }
                    return null
                }
            }
            loadUrl("https://localhost/index.html?window=bg-radio&platform=android")
        }
    }

    private fun servePublicAsset(context: Context, rawPath: String): WebResourceResponse? {
        val cleaned = rawPath.trimStart('/').ifEmpty { "index.html" }
        val assetPath = "public/$cleaned"
        return try {
            val stream = context.assets.open(assetPath)
            val mime = OverlayWebViewFactory.guessMimeType(cleaned)
            WebResourceResponse(mime, OverlayWebViewFactory.encodingForMimeType(mime), stream)
        } catch (_: IOException) {
            if (!cleaned.contains('.')) {
                try {
                    val fallback = context.assets.open("public/index.html")
                    WebResourceResponse("text/html", "UTF-8", fallback)
                } catch (_: IOException) {
                    null
                }
            } else {
                null
            }
        }
    }

    private class BgRadioJsBridge(private val appContext: Context) {
        @JavascriptInterface
        fun checkOverlayPermission(): Boolean = DeviceHelpers.canDrawOverlays(appContext)

        @JavascriptInterface
        fun updateRadioService(json: String) {
            val obj = runCatching { JSONObject(json) }.getOrNull() ?: return
            val active = obj.optBoolean("active", true)
            if (!active) {
                RadioForegroundService.stop(appContext)
                return
            }
            RadioForegroundService.startOrUpdate(
                appContext,
                RadioServiceState(
                    active = true,
                    roomName = obj.optString("roomName", "Media Share"),
                    presence = obj.optString("presence", "online"),
                    overlayEnabled = obj.optBoolean("overlayEnabled", true),
                    mode = RadioMode.fromWire(obj.optString("mode")),
                    radioActive = obj.optBoolean("radioActive", false),
                    radioSummary = obj.optString("radioSummary").ifBlank { null },
                    radioMuted = obj.optBoolean("radioMuted", false),
                ),
            )
        }

        @JavascriptInterface
        fun postNotification(json: String) {
            val obj = runCatching { JSONObject(json) }.getOrNull() ?: return
            RadioNotificationBuilder.postEventNotification(
                context = appContext,
                id = obj.optString("id", System.currentTimeMillis().toString()),
                title = obj.optString("title", "Media Share Comms"),
                body = obj.optString("body", ""),
                silent = obj.optBoolean("silent", true),
                mediaUrl = obj.optString("mediaUrl").ifBlank { null },
                mediaType = obj.optString("mediaType").ifBlank { null },
                previewPayloadJson = obj.optJSONObject("previewPayload")?.toString(),
            )
        }

        @JavascriptInterface
        fun triggerHaptic(style: String) {
            DeviceHelpers.triggerHaptic(appContext, style)
        }

        @JavascriptInterface
        fun showOverlay(json: String) {
            RadioForegroundService.getOrCreateOverlays(appContext).showMediaOverlay(json)
        }

        @JavascriptInterface
        fun hideOverlay(expectedQueueEntryId: String) {
            RadioForegroundService.overlays?.hideMediaOverlay(expectedQueueEntryId.ifBlank { null })
        }

        @JavascriptInterface
        fun sendOverlayCommand(json: String) {
            RadioForegroundService.overlays?.sendMediaCommand(json)
        }

        @JavascriptInterface
        fun pushChatOverlay(json: String) {
            RadioForegroundService.getOrCreateOverlays(appContext).pushChatOverlay(json)
        }

        @JavascriptInterface
        fun hideChatOverlay() {
            RadioForegroundService.overlays?.hideChatOverlay()
        }

        @JavascriptInterface
        fun pushChatLiveVoice(json: String) {
            RadioForegroundService.getOrCreateOverlays(appContext).pushChatLiveVoice(json)
        }

        @JavascriptInterface
        fun pushToastOverlay(json: String) {
            RadioForegroundService.getOrCreateOverlays(appContext).pushToastOverlay(json)
        }

        @JavascriptInterface
        fun hideToastOverlay() {
            RadioForegroundService.overlays?.hideToastOverlay()
        }

        @JavascriptInterface
        fun pushSubscribeOverlay(json: String) {
            RadioForegroundService.getOrCreateOverlays(appContext).pushSubscribeOverlay(json)
        }

        @JavascriptInterface
        fun hideSubscribeOverlay() {
            RadioForegroundService.overlays?.hideSubscribeOverlay()
        }

        @JavascriptInterface
        fun pushInviteOverlay(json: String) {
            RadioForegroundService.getOrCreateOverlays(appContext).pushInviteOverlay(json)
        }

        @JavascriptInterface
        fun hideInviteOverlay() {
            RadioForegroundService.overlays?.hideInviteOverlay()
        }

        @JavascriptInterface
        fun postInviteNotification(json: String) {
            RadioNotificationBuilder.postInviteNotification(appContext, json)
        }

        @JavascriptInterface
        fun playNotificationEffect(assetPath: String, volume: Double) {
            if (assetPath.isNotBlank()) {
                AndroidNotificationAudioPlayer.playAssetEffect(appContext, assetPath, volume.toFloat())
            }
        }

        @JavascriptInterface
        fun playNotificationTrack(
            trackId: String,
            url: String,
            volume: Double,
            muted: Boolean,
            startMs: Int,
            clipId: String,
        ) {
            AndroidNotificationAudioPlayer.playTrack(trackId, url, volume.toFloat(), muted, startMs, clipId.ifBlank { null })
        }

        @JavascriptInterface
        fun updateNotificationTrack(json: String) {
            val obj = runCatching { JSONObject(json) }.getOrNull() ?: return
            val trackId = obj.optString("trackId")
            if (trackId.isBlank()) return
            val volume = if (obj.has("volume")) obj.optDouble("volume").toFloat() else null
            val muted = if (obj.has("muted")) obj.optBoolean("muted") else null
            val seekMs = if (obj.has("seekMs")) obj.optInt("seekMs") else null
            val playbackRate = if (obj.has("playbackRate")) obj.optDouble("playbackRate").toFloat() else null
            AndroidNotificationAudioPlayer.updateTrack(trackId, volume, muted, seekMs, playbackRate)
        }

        @JavascriptInterface
        fun stopNotificationTrack(trackId: String) {
            AndroidNotificationAudioPlayer.stopTrack(trackId)
        }

        @JavascriptInterface
        fun stopAllNotificationTracks() {
            AndroidNotificationAudioPlayer.stopAll()
        }
    }

    companion object {
        private const val TAG = "HeadlessRadioHost"
    }
}
