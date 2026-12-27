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
    private val inviteSlot = OverlaySlot(context, windowManager, "invite-overlay")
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
    private fun inviteHeightPx(): Int {
        val screenH = context.resources.displayMetrics.heightPixels
        return dp(280).coerceAtMost((screenH * 0.65f).toInt())
    }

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
        inviteSlot.dispatchIfReady("ui:hud_scale", payload)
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
        val auxSlots = listOf(chatSlot, toastSlot, subscribeSlot, inviteSlot)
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

    fun pushInviteOverlay(payloadJson: String) = runOnMain {
        if (!canDraw()) {
            // Fallback to high-priority notification with Join / Decline actions
            RadioNotificationBuilder.postInviteNotification(context, payloadJson)
            return@runOnMain
        }
        val wasAttached = inviteSlot.isAttached()
        val screenW = context.resources.displayMetrics.widthPixels
        val targetW = (screenW - dp(24)).coerceAtMost(dp(420)).coerceAtLeast(dp(260))
        val params = interactiveOverlayParams(
            w = targetW,
            h = inviteHeightPx(),
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL,
            x = 0,
            y = dp(48),
        )
        inviteSlot.ensureAttached(
            params,
            object : OverlayHostCallbacks {
                override fun onInviteAction(action: String, inviteJson: String) {
                    val inviteObj = runCatching { JSONObject(inviteJson) }.getOrNull() ?: return
                    val normalizedAction = if (action == "join") "join" else "decline"
                    val eventJson = JSONObject()
                        .put("type", "invite_action")
                        .put("action", normalizedAction)
                        .put("invite", inviteObj)
                        .toString()
                    RadioBridgePlugin.emitRawEvent("radio:action", eventJson)
                    if (normalizedAction == "join") {
                        val openIntent = android.content.Intent(context, MainActivity::class.java).apply {
                            flags = android.content.Intent.FLAG_ACTIVITY_NEW_TASK or
                                android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP or
                                android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP
                        }
                        runCatching { context.startActivity(openIntent) }
                    }
                }

                override fun onHideInviteOverlay() {
                    hideInviteOverlay()
                }
            },
        )
        if (!wasAttached) {
            inviteSlot.dispatch("ui:hud_scale", JSONObject().put("scale", hudScale.toDouble()).toString())
        }
        inviteSlot.dispatch("invite_overlay:push", payloadJson)
    }

    fun hideInviteOverlay() = runOnMain {
        inviteSlot.dispatchIfReady("invite_overlay:clear", "{}")
        inviteSlot.destroy()
    }

    fun destroyAll() = runOnMain {
        subscribeCleanupRunnable?.let { mainHandler.removeCallbacks(it) }
        subscribeCleanupRunnable = null
        mediaPool.destroyAll()
        chatSlot.destroy()
        toastSlot.destroy()
        subscribeSlot.destroy()
        inviteSlot.destroy()
    }

    private fun interactiveOverlayParams(w: Int, h: Int, gravity: Int, x: Int, y: Int): WindowManager.LayoutParams =
        WindowManager.LayoutParams(
            w,
            h,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            this.gravity = gravity
            this.x = x
            this.y = y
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
