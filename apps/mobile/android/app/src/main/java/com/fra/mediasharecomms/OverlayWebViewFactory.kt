package com.fra.mediasharecomms

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.view.ContextThemeWrapper
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.IOException

interface OverlayHostCallbacks {
    fun onOverlayReady() {}
    fun onMoveOverlayBy(deltaX: Float, deltaY: Float) {}
    fun onHideOverlay(queueEntryId: String) {}
    fun onOverlayPresented(queueEntryId: String) {}
    fun onClipMuteToggle(mediaId: String) {}
    fun onOverlayVoteSkip(queueEntryId: String) {}
    fun onResizeOverlay(width: Int, height: Int) {}
}

object OverlayWebViewFactory {
    private const val ORIGIN = "https://localhost"
    private val assetLoaderLock = Any()

    @Volatile
    private var cachedAssetLoaderContext: Context? = null

    @Volatile
    private var cachedAssetLoader: WebViewAssetLoader? = null

    private fun getAssetLoader(context: Context): WebViewAssetLoader {
        val appContext = context.applicationContext
        val existing = cachedAssetLoader
        if (existing != null && cachedAssetLoaderContext === appContext) {
            return existing
        }
        return synchronized(assetLoaderLock) {
            val current = cachedAssetLoader
            if (current != null && cachedAssetLoaderContext === appContext) {
                current
            } else {
                WebViewAssetLoader.Builder()
                    .setDomain("localhost")
                    .addPathHandler("/") { path -> servePublicAsset(appContext, path) }
                    .build()
                    .also {
                        cachedAssetLoaderContext = appContext
                        cachedAssetLoader = it
                    }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun create(
        context: Context,
        windowParam: String,
        hostCallbacks: OverlayHostCallbacks?,
        onPageReady: (WebView) -> Unit,
    ): WebView {
        val assetLoader = getAssetLoader(context)

        val themedContext = ContextThemeWrapper(context, R.style.AppTheme)
        return WebView(themedContext).apply {
            setBackgroundColor(Color.TRANSPARENT)
            setLayerType(View.LAYER_TYPE_NONE, null)
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true)
            }

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                @Suppress("DEPRECATION")
                databaseEnabled = false
                @Suppress("DEPRECATION")
                saveFormData = false
                setSupportMultipleWindows(false)
                @Suppress("DEPRECATION")
                setGeolocationEnabled(false)
                setNeedInitialFocus(false)
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
            }

            if (hostCallbacks != null) {
                addJavascriptInterface(
                    OverlayJsBridge(hostCallbacks),
                    "__MSC_OVERLAY_HOST__",
                )
            }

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

                override fun onPageFinished(view: WebView, url: String?) {
                    super.onPageFinished(view, url)
                    onPageReady(view)
                }
            }

            loadUrl("$ORIGIN/index.html?window=$windowParam&platform=android")
        }
    }

    fun dispatchEvent(webView: WebView?, channel: String, payloadJson: String) {
        if (webView == null) return
        val escapedChannel = JSONObject.quote(channel)
        val js = "window.__MSC_ANDROID_EVENT__ && window.__MSC_ANDROID_EVENT__($escapedChannel, $payloadJson);"
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun servePublicAsset(context: Context, rawPath: String): WebResourceResponse? {
        val cleaned = rawPath.trimStart('/').ifEmpty { "index.html" }
        val assetPath = "public/$cleaned"
        return try {
            val stream = context.assets.open(assetPath)
            val mime = guessMimeType(cleaned)
            WebResourceResponse(mime, "UTF-8", stream)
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

    private fun guessMimeType(path: String): String {
        val ext = Uri.parse(path).lastPathSegment?.substringAfterLast('.', "")?.lowercase().orEmpty()
        return when (ext) {
            "html" -> "text/html"
            "js", "mjs" -> "application/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "mp3" -> "audio/mpeg"
            "wav" -> "audio/wav"
            "ogg" -> "audio/ogg"
            "woff2" -> "font/woff2"
            "woff" -> "font/woff"
            else -> "application/octet-stream"
        }
    }

    private class OverlayJsBridge(private val callbacks: OverlayHostCallbacks) {
        @JavascriptInterface
        fun onOverlayReady() {
            callbacks.onOverlayReady()
        }

        @JavascriptInterface
        fun moveOverlayBy(deltaX: Double, deltaY: Double) {
            callbacks.onMoveOverlayBy(deltaX.toFloat(), deltaY.toFloat())
        }

        @JavascriptInterface
        fun hideOverlay(queueEntryId: String) {
            callbacks.onHideOverlay(queueEntryId)
        }

        @JavascriptInterface
        fun notifyOverlayPresented(queueEntryId: String) {
            callbacks.onOverlayPresented(queueEntryId)
        }

        @JavascriptInterface
        fun notifyClipMuteToggle(mediaId: String) {
            callbacks.onClipMuteToggle(mediaId)
        }

        @JavascriptInterface
        fun notifyOverlayVoteSkip(queueEntryId: String) {
            callbacks.onOverlayVoteSkip(queueEntryId)
        }

        @JavascriptInterface
        fun resizeOverlay(width: Double, height: Double) {
            callbacks.onResizeOverlay(width.toInt(), height.toInt())
        }
    }
}
