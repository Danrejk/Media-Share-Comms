package com.fra.mediasharecomms

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import android.webkit.WebViewClient

class OverlaySlot(
    private val context: Context,
    private val windowManager: WindowManager,
    private val windowParam: String,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var fallbackReadyRunnable: Runnable? = null

    var webView: WebView? = null
        private set
    var layoutParams: WindowManager.LayoutParams? = null
        private set

    private var ready = false
    private val pending = mutableListOf<Pair<String, String>>()

    fun isAttached(): Boolean = webView != null

    fun ensureAttached(
        params: WindowManager.LayoutParams,
        hostCallbacks: OverlayHostCallbacks? = null,
    ): WebView {
        webView?.let { return it }
        val wrappedCallbacks = object : OverlayHostCallbacks {
            override fun onOverlayReady() {
                mainHandler.post { markReady() }
                hostCallbacks?.onOverlayReady()
            }

            override fun onMoveOverlayBy(deltaX: Float, deltaY: Float) {
                mainHandler.post { hostCallbacks?.onMoveOverlayBy(deltaX, deltaY) }
            }

            override fun onHideOverlay(queueEntryId: String) {
                mainHandler.post { hostCallbacks?.onHideOverlay(queueEntryId) }
            }

            override fun onOverlayPresented(queueEntryId: String) {
                hostCallbacks?.onOverlayPresented(queueEntryId)
            }

            override fun onClipMuteToggle(mediaId: String) {
                hostCallbacks?.onClipMuteToggle(mediaId)
            }

            override fun onOverlayVoteSkip(queueEntryId: String) {
                hostCallbacks?.onOverlayVoteSkip(queueEntryId)
            }

            override fun onResizeOverlay(width: Int, height: Int) {
                mainHandler.post { hostCallbacks?.onResizeOverlay(width, height) }
            }
        }

        val wv = OverlayWebViewFactory.create(context, windowParam, wrappedCallbacks) {
            fallbackReadyRunnable?.let { mainHandler.removeCallbacks(it) }
            val fallback = Runnable { markReady() }
            fallbackReadyRunnable = fallback
            mainHandler.postDelayed(fallback, 600L)
        }
        layoutParams = params
        webView = wv
        try {
            windowManager.addView(wv, params)
        } catch (err: Exception) {
            Log.e("OverlaySlot", "Failed to add overlay window '$windowParam'", err)
        }
        return wv
    }

    private fun markReady() {
        fallbackReadyRunnable?.let { mainHandler.removeCallbacks(it) }
        fallbackReadyRunnable = null
        val current = webView ?: return
        ready = true
        val queued = pending.toList()
        pending.clear()
        for ((channel, payload) in queued) {
            OverlayWebViewFactory.dispatchEvent(current, channel, payload)
        }
    }

    fun dispatch(channel: String, payloadJson: String) {
        val current = webView
        if (current != null && ready) {
            OverlayWebViewFactory.dispatchEvent(current, channel, payloadJson)
        } else {
            pending.add(channel to payloadJson)
        }
    }

    fun dispatchIfReady(channel: String, payloadJson: String) {
        if (webView != null && ready) {
            OverlayWebViewFactory.dispatchEvent(webView, channel, payloadJson)
        }
    }

    fun destroy() {
        fallbackReadyRunnable?.let { mainHandler.removeCallbacks(it) }
        fallbackReadyRunnable = null
        val view = webView ?: return
        webView = null
        layoutParams = null
        ready = false
        pending.clear()
        runCatching { view.stopLoading() }
        runCatching { view.onPause() }
        runCatching { view.clearHistory() }
        runCatching { view.clearCache(false) }
        runCatching { view.loadUrl("about:blank") }
        runCatching { view.removeJavascriptInterface("__MSC_OVERLAY_HOST__") }
        runCatching { view.webChromeClient = null }
        runCatching { view.webViewClient = WebViewClient() }
        runCatching { view.setOnTouchListener(null) }
        try {
            windowManager.removeView(view)
        } catch (err: Exception) {
            Log.e("OverlaySlot", "Failed to remove overlay window '$windowParam'", err)
        }
        runCatching { (view.parent as? ViewGroup)?.removeView(view) }
        runCatching { view.removeAllViews() }
        runCatching { view.destroy() }
    }
}
