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

            override fun onSetMiniMode(enabled: Boolean, widthDp: Int?, heightDp: Int?) {
                mainHandler.post { hostCallbacks?.onSetMiniMode(enabled, widthDp, heightDp) }
            }

            override fun onInviteAction(action: String, inviteJson: String) {
                mainHandler.post { hostCallbacks?.onInviteAction(action, inviteJson) }
            }

            override fun onHideInviteOverlay() {
                mainHandler.post { hostCallbacks?.onHideInviteOverlay() }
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
            enqueuePendingEvent(pending, channel, payloadJson)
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

    internal companion object {
        const val MAX_PENDING_EVENTS = 64

        // Regex checks avoid org.json.JSONObject stubs in plain JVM unit tests.
        private val OVERLAY_LIVE_CHUNK_REGEX = Regex(""""type"\s*:\s*"live_chunk"""")
        private val CHAT_LIVE_LEVEL_REGEX = Regex(""""action"\s*:\s*"level"""")
        private val OVERLAY_CRITICAL_CMD_REGEX = Regex(""""type"\s*:\s*"(?:prepare|start|set_audio)"""")

        private fun isDroppableEvent(channel: String, payloadJson: String): Boolean =
            (channel == "overlay:command" && OVERLAY_LIVE_CHUNK_REGEX.containsMatchIn(payloadJson)) ||
                (channel == "chat_overlay:live_voice" && CHAT_LIVE_LEVEL_REGEX.containsMatchIn(payloadJson))

        private fun isCriticalEvent(channel: String, payloadJson: String): Boolean =
            channel == "ui:hud_scale" ||
                (channel == "overlay:command" && OVERLAY_CRITICAL_CMD_REGEX.containsMatchIn(payloadJson))

        internal fun enqueuePendingEvent(
            pending: MutableList<Pair<String, String>>,
            channel: String,
            payloadJson: String,
            maxSize: Int = MAX_PENDING_EVENTS,
        ) {
            val safeMax = maxSize.coerceAtLeast(1)
            while (pending.size >= safeMax) {
                val droppableIdx = pending.indexOfFirst { (ch, payload) -> isDroppableEvent(ch, payload) }
                if (droppableIdx >= 0) {
                    pending.removeAt(droppableIdx)
                    continue
                }
                val nonCriticalIdx = pending.indexOfFirst { (ch, payload) -> !isCriticalEvent(ch, payload) }
                if (nonCriticalIdx >= 0) {
                    pending.removeAt(nonCriticalIdx)
                    continue
                }
                if (!isCriticalEvent(channel, payloadJson)) {
                    return
                }
                pending.removeAt(0)
            }
            pending.add(channel to payloadJson)
        }
    }
}
