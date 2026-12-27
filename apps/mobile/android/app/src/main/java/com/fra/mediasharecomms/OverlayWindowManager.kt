package com.fra.mediasharecomms

import android.content.ComponentCallbacks2
import android.content.Context
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import org.json.JSONObject

class OverlayWindowManager(private val context: Context) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager

    private val mediaPool = MediaOverlayPool(context, windowManager)
    private val chatSlot = OverlaySlot(context, windowManager, "chat-overlay")
    private val toastSlot = OverlaySlot(context, windowManager, "toast-overlay")
    private val subscribeSlot = OverlaySlot(context, windowManager, "subscribe-overlay")
    private var subscribeCleanupRunnable: Runnable? = null

    private var hudScale: Float = OverlayPrefs.loadHudScale(context)

    private fun canDraw(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(context)

    private fun overlayType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

    private fun chatHeightPx(): Int {
        val screenH = context.resources.displayMetrics.heightPixels
        return (screenH * 0.70f).toInt().coerceAtLeast(dp(380))
    }
    private fun toastHeightPx(): Int = dp((180 * hudScale).toInt().coerceIn(90, 260))

    fun setHudScale(scale: Float) = runOnMain {
        val clamped = OverlayBounds.clampHudScale(scale)
        hudScale = clamped
        OverlayPrefs.saveHudScale(context, clamped)

        mediaPool.setHudScale(clamped)
        updateSlotHeight(chatSlot, chatHeightPx(), "chat")
        updateSlotHeight(toastSlot, toastHeightPx(), "toast")

        val payload = JSONObject().put("scale", clamped.toDouble()).toString()
        chatSlot.dispatchIfReady("ui:hud_scale", payload)
        toastSlot.dispatchIfReady("ui:hud_scale", payload)
        subscribeSlot.dispatchIfReady("ui:hud_scale", payload)
    }

    fun showMediaOverlay(payloadJson: String) = runOnMain {
        mediaPool.show(payloadJson, hudScale)
    }

    fun sendMediaCommand(commandJson: String) = runOnMain {
        mediaPool.sendCommand(commandJson)
    }

    fun hideMediaOverlay(expectedQueueEntryId: String?) = runOnMain {
        mediaPool.hide(expectedQueueEntryId)
    }

    fun moveMediaBy(deltaX: Float, deltaY: Float) = runOnMain {
        mediaPool.moveBy(deltaX, deltaY)
    }

    fun resizeMediaOverlay(width: Int, height: Int) = runOnMain {
        mediaPool.resize(width, height, hudScale)
    }

    fun setOverlayMiniMode(enabled: Boolean, widthDp: Int? = null, heightDp: Int? = null) = runOnMain {
        mediaPool.setMiniMode(enabled, widthDp, heightDp, hudScale)
    }

    @Suppress("DEPRECATION")
    fun trimMemory(level: Int) = runOnMain {
        mediaPool.trimMemory(level)
        val shouldTrim = DeviceHelpers.shouldTrimWebViewCaches(level)
        val isCritical = level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level == ComponentCallbacks2.TRIM_MEMORY_COMPLETE ||
            level == ComponentCallbacks2.TRIM_MEMORY_MODERATE
        if (shouldTrim) {
            NotificationThumbnailLoader.clearCache()
        }
        val auxSlots = listOf(chatSlot, toastSlot, subscribeSlot)
        for (slot in auxSlots) {
            val wv = slot.webView ?: continue
            if (wv.visibility != View.VISIBLE) {
                slot.destroy()
            } else if (shouldTrim) {
                runCatching { wv.clearCache(false) }
            }
        }
        if (isCritical && subscribeSlot.webView != null) {
            hideSubscribeOverlay()
        }
    }

    private fun updateSlotHeight(slot: OverlaySlot, heightPx: Int, label: String) {
        val view = slot.webView ?: return
        val params = slot.layoutParams ?: return
        params.height = heightPx
        try {
            windowManager.updateViewLayout(view, params)
        } catch (err: Exception) {
            Log.e("OverlayWindowManager", "Failed to scale $label overlay layout", err)
        }
    }

    fun pushChatOverlay(payloadJson: String) = runOnMain {
        if (!canDraw()) return@runOnMain
        val wasAttached = chatSlot.isAttached()
        chatSlot.ensureAttached(clickThroughParams(WindowManager.LayoutParams.MATCH_PARENT, chatHeightPx(), Gravity.BOTTOM or Gravity.END, dp(4), dp(24)))
        if (!wasAttached) {
            chatSlot.dispatch("ui:hud_scale", JSONObject().put("scale", hudScale.toDouble()).toString())
        }
        chatSlot.dispatch("chat_overlay:message", payloadJson)
    }

    fun pushChatLiveVoice(payloadJson: String) = runOnMain {
        if (!canDraw()) return@runOnMain
        val wasAttached = chatSlot.isAttached()
        chatSlot.ensureAttached(clickThroughParams(WindowManager.LayoutParams.MATCH_PARENT, chatHeightPx(), Gravity.BOTTOM or Gravity.END, dp(4), dp(24)))
        if (!wasAttached) {
            chatSlot.dispatch("ui:hud_scale", JSONObject().put("scale", hudScale.toDouble()).toString())
        }
        chatSlot.dispatch("chat_overlay:live_voice", payloadJson)
    }

    fun hideChatOverlay() = runOnMain {
        chatSlot.dispatchIfReady("chat_overlay:clear", "{}")
        chatSlot.destroy()
    }

    fun pushToastOverlay(payloadJson: String) = runOnMain {
        if (!canDraw()) return@runOnMain
        val wasAttached = toastSlot.isAttached()
        toastSlot.ensureAttached(clickThroughParams(WindowManager.LayoutParams.MATCH_PARENT, toastHeightPx(), Gravity.TOP or Gravity.CENTER_HORIZONTAL, 0, dp(32)))
        if (!wasAttached) {
            toastSlot.dispatch("ui:hud_scale", JSONObject().put("scale", hudScale.toDouble()).toString())
        }
        toastSlot.dispatch("toast_overlay:push", payloadJson)
    }

    fun hideToastOverlay() = runOnMain {
        toastSlot.dispatchIfReady("toast_overlay:clear", "{}")
        toastSlot.destroy()
    }

    fun pushSubscribeOverlay(payloadJson: String) = runOnMain {
        if (!canDraw()) return@runOnMain
        val wasAttached = subscribeSlot.isAttached()
        subscribeSlot.ensureAttached(clickThroughParams(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT, Gravity.TOP or Gravity.START, 0, 0))
        if (!wasAttached) {
            subscribeSlot.dispatch("ui:hud_scale", JSONObject().put("scale", hudScale.toDouble()).toString())
        }
        subscribeSlot.dispatch("subscribe_overlay:trigger", payloadJson)
        subscribeCleanupRunnable?.let { mainHandler.removeCallbacks(it) }
        val cleanup = Runnable { hideSubscribeOverlay() }
        subscribeCleanupRunnable = cleanup
        mainHandler.postDelayed(cleanup, 5300L)
    }

    fun hideSubscribeOverlay() = runOnMain {
        subscribeCleanupRunnable?.let { mainHandler.removeCallbacks(it) }
        subscribeCleanupRunnable = null
        subscribeSlot.dispatchIfReady("subscribe_overlay:clear", "{}")
        subscribeSlot.destroy()
    }

    fun destroyAll() = runOnMain {
        subscribeCleanupRunnable?.let { mainHandler.removeCallbacks(it) }
        subscribeCleanupRunnable = null
        mediaPool.destroyAll()
        chatSlot.destroy()
        toastSlot.destroy()
        subscribeSlot.destroy()
    }

    private fun clickThroughParams(w: Int, h: Int, gravity: Int, x: Int, y: Int): WindowManager.LayoutParams =
        WindowManager.LayoutParams(
            w,
            h,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            this.gravity = gravity
            this.x = x
            this.y = y
        }

    private fun dp(value: Int): Int = (value * context.resources.displayMetrics.density).toInt()

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
    }
}
