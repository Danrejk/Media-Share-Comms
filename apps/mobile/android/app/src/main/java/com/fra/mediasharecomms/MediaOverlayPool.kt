package com.fra.mediasharecomms

import android.content.Context
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.DisplayMetrics
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import org.json.JSONObject

class MediaOverlayPool(
    private val context: Context,
    private val windowManager: WindowManager,
) {
    private data class MediaEntry(
        val entryId: String,
        val slot: OverlaySlot,
        var lastAspect: Pair<Int, Int>,
        val slotIndex: Int,
        var clipId: String = "",
        var userMuted: Boolean = false,
        var userMoved: Boolean = false,
        var miniMode: Boolean = false,
        var preMiniSize: Pair<Int, Int>? = null,
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val entries = LinkedHashMap<String, MediaEntry>()

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
    }

    private fun canDraw(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(context)

    private fun screenSize(): Pair<Int, Int> {
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        windowManager.defaultDisplay.getRealMetrics(metrics)
        return metrics.widthPixels to metrics.heightPixels
    }

    private fun overlayType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

    private fun dp(value: Int): Int = (value * context.resources.displayMetrics.density).toInt()
    private fun marginX(): Int = dp(8)
    private fun marginTop(): Int = dp(28)
    private fun marginBottom(): Int = dp(24)

    fun show(payloadJson: String, hudScale: Float) = runOnMain {
        if (!canDraw()) return@runOnMain
        val parsed = runCatching { JSONObject(payloadJson) }.getOrNull()
        val entryId = parsed?.optString("queueEntryId").orEmpty().ifBlank { "default" }
        val clipId = parsed?.optString("clipId").orEmpty()
        val wasAttached = entries.containsKey(entryId)
        val entry = ensureEntry(entryId, hudScale)
        if (clipId.isNotBlank()) {
            entry.clipId = clipId
        }
        val command = JSONObject()
            .put("type", "prepare")
            .put("payload", parsed ?: JSONObject())
            .toString()
        entry.slot.dispatch("overlay:command", command)
        if (!wasAttached) {
            entry.slot.dispatch("ui:hud_scale", JSONObject().put("scale", hudScale.toDouble()).toString())
        }
        entry.slot.webView?.onResume()
        entry.slot.webView?.visibility = View.VISIBLE
    }

    fun sendCommand(commandJson: String) = runOnMain {
        if (entries.isEmpty()) return@runOnMain
        val parsed = runCatching { JSONObject(commandJson) }.getOrNull()
        val type = parsed?.optString("type").orEmpty()
        if (type == "set_audio") {
            for (entry in entries.values) {
                entry.slot.dispatch("overlay:command", commandJson)
            }
            return@runOnMain
        }
        val targetId = when (type) {
            "start" -> parsed?.optJSONObject("payload")?.optString("queueEntryId").orEmpty()
            "live_chunk", "live_stop" -> parsed?.optString("streamId").orEmpty()
            else -> ""
        }
        val target = if (targetId.isNotBlank()) entries[targetId] else entries.values.lastOrNull()
        if (type == "start") {
            target?.slot?.webView?.onResume()
        }
        target?.slot?.dispatch("overlay:command", commandJson)
    }

    fun hide(expectedQueueEntryId: String?) = runOnMain {
        if (expectedQueueEntryId.isNullOrBlank()) {
            destroyAll()
            return@runOnMain
        }
        val removed = entries.remove(expectedQueueEntryId)
        if (removed != null) {
            if (removed.clipId.isNotBlank()) {
                AndroidNotificationAudioPlayer.clearClipMuted(removed.clipId)
            }
            val stopCmd = JSONObject().put("type", "stop").toString()
            removed.slot.dispatchIfReady("overlay:command", stopCmd)
            removed.slot.destroy()
        }
        val eventJson = JSONObject()
            .put("type", "overlay_dismissed")
            .put("queueEntryId", expectedQueueEntryId)
            .toString()
        RadioBridgePlugin.emitRawEvent("radio:action", eventJson)
    }

    fun moveBy(deltaX: Float, deltaY: Float, entryId: String? = null) = runOnMain {
        val entry = if (!entryId.isNullOrBlank()) entries[entryId] else entries.values.lastOrNull()
        val params = entry?.slot?.layoutParams ?: return@runOnMain
        moveToDragged(entry, params.x, params.y, deltaX, deltaY)
        persistPosition(entry)
    }

    private fun moveToDragged(entry: MediaEntry, startX: Int, startY: Int, deltaX: Float, deltaY: Float) {
        val view = entry.slot.webView ?: return
        val params = entry.slot.layoutParams ?: return
        val (screenW, screenH) = screenSize()
        val (nextX, nextY) = OverlayDragMath.computeDraggedPosition(
            startX, startY, deltaX, deltaY, params.width, params.height,
            screenW, screenH, marginX(), marginTop(), marginBottom(),
        )
        if (nextX == params.x && nextY == params.y) return
        params.x = nextX
        params.y = nextY
        entry.userMoved = true
        try {
            windowManager.updateViewLayout(view, params)
        } catch (err: Exception) {
            Log.e("MediaOverlayPool", "Failed to move overlay '${entry.entryId}'", err)
        }
    }

    private fun persistPosition(entry: MediaEntry) {
        val params = entry.slot.layoutParams ?: return
        OverlayPrefs.saveMediaPosition(context, params.x, params.y)
    }

    fun resize(width: Int, height: Int, hudScale: Float, entryId: String? = null) = runOnMain {
        val entry = if (!entryId.isNullOrBlank()) entries[entryId] else entries.values.lastOrNull()
        entry ?: return@runOnMain
        entry.lastAspect = width.coerceAtLeast(1) to height.coerceAtLeast(1)
        val (screenW, screenH) = screenSize()
        if (entry.miniMode) {
            val (fitW, fitH) = OverlayBounds.computeFittedSize(
                entry.lastAspect.first,
                entry.lastAspect.second,
                screenW,
                screenH,
                hudScale,
            )
            entry.preMiniSize = fitW to (fitH + dp(32))
            return@runOnMain
        }
        applySize(entry, screenW, screenH, hudScale)
    }

    fun setMiniMode(enabled: Boolean, widthDp: Int? = null, heightDp: Int? = null, hudScale: Float, entryId: String? = null) = runOnMain {
        val entry = if (!entryId.isNullOrBlank()) entries[entryId] else entries.values.lastOrNull()
        entry ?: return@runOnMain
        val view = entry.slot.webView ?: return@runOnMain
        val params = entry.slot.layoutParams ?: return@runOnMain
        val (screenW, screenH) = screenSize()

        if (enabled) {
            if (!entry.miniMode) {
                entry.preMiniSize = params.width to params.height
                entry.miniMode = true
            }
            val (preW, preH) = entry.preMiniSize ?: (params.width to params.height)
            val density = context.resources.displayMetrics.density
            val (miniW, miniH) = if (widthDp != null && widthDp > 0 && heightDp != null && heightDp > 0) {
                computeMiniDimensionsPx(
                    widthDp = widthDp,
                    heightDp = heightDp,
                    density = density,
                    screenW = screenW,
                    screenH = screenH,
                    marginX = marginX(),
                    marginTop = marginTop(),
                    marginBottom = marginBottom(),
                )
            } else {
                val aspect = entry.lastAspect.first.toDouble() / entry.lastAspect.second.coerceAtLeast(1).toDouble()
                computeMiniDimensionsPxFromCurrent(
                    preMiniWidthPx = preW,
                    preMiniHeightPx = preH,
                    aspectRatio = aspect,
                    density = density,
                    screenW = screenW,
                    screenH = screenH,
                    marginX = marginX(),
                    marginTop = marginTop(),
                    marginBottom = marginBottom(),
                )
            }
            params.width = miniW
            params.height = miniH
        } else {
            val restore = entry.preMiniSize
            entry.miniMode = false
            entry.preMiniSize = null
            if (restore != null) {
                params.width = restore.first
                params.height = restore.second
            } else {
                applySize(entry, screenW, screenH, hudScale)
                return@runOnMain
            }
        }

        params.x = OverlayBounds.clampRange(params.x, params.width, screenW, marginX(), marginX())
        params.y = OverlayBounds.clampRange(params.y, params.height, screenH, marginTop(), marginBottom())
        if (entry.clipId.isNotBlank()) {
            AndroidNotificationAudioPlayer.setClipMuted(entry.clipId, entry.userMuted || entry.miniMode)
        }
        // Intentionally do NOT persist mini-mode size or adjusted position in OverlayPrefs.
        try {
            windowManager.updateViewLayout(view, params)
        } catch (err: Exception) {
            Log.e("MediaOverlayPool", "Failed to apply mini mode=$enabled on '${entry.entryId}'", err)
        }
    }

    fun setHudScale(hudScale: Float) = runOnMain {
        val (screenW, screenH) = screenSize()
        val scaleJson = JSONObject().put("scale", hudScale.toDouble()).toString()
        for (entry in entries.values) {
            if (entry.miniMode) {
                val (fitW, fitH) = OverlayBounds.computeFittedSize(
                    entry.lastAspect.first,
                    entry.lastAspect.second,
                    screenW,
                    screenH,
                    hudScale,
                )
                entry.preMiniSize = fitW to (fitH + dp(32))
            } else {
                applySize(entry, screenW, screenH, hudScale)
            }
            entry.slot.dispatchIfReady("ui:hud_scale", scaleJson)
        }
    }

    fun trimMemory(level: Int) = runOnMain {
        val shouldTrim = DeviceHelpers.shouldTrimWebViewCaches(level)
        val iterator = entries.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next().value
            val wv = entry.slot.webView
            if (wv == null || wv.visibility != View.VISIBLE) {
                entry.slot.destroy()
                iterator.remove()
            } else if (shouldTrim) {
                runCatching { wv.clearCache(false) }
            }
        }
    }

    fun destroyAll() = runOnMain {
        for (entry in entries.values) {
            if (entry.clipId.isNotBlank()) {
                AndroidNotificationAudioPlayer.clearClipMuted(entry.clipId)
            }
            entry.slot.destroy()
        }
        entries.clear()
    }

    private fun ensureEntry(entryId: String, hudScale: Float): MediaEntry {
        entries[entryId]?.let { return it }

        val maxSlots = effectiveMaxOverlays(DeviceHelpers.isLowRamDevice(context))
        val toEvict = evictOverflowKeys(entries.keys.toList(), maxSlots - 1)
        for (oldId in toEvict) {
            entries.remove(oldId)?.slot?.destroy()
            RadioBridgePlugin.emitRawEvent("radio:action", JSONObject().put("type", "overlay_dismissed").put("queueEntryId", oldId).toString())
        }

        val usedIndices = entries.values.map { it.slotIndex }.toSet()
        val slotIndex = (0 until maxSlots).firstOrNull { it !in usedIndices } ?: 0
        val (screenW, screenH) = screenSize()
        val aspect = 16 to 9
        val (fitW, fitH) = OverlayBounds.computeFittedSize(aspect.first, aspect.second, screenW, screenH, hudScale)
        val totalH = fitH + dp(32)
        val (savedX, savedY) = OverlayPrefs.loadMediaPosition(context, dp(8), dp(48))
        val existingRects = entries.values.mapNotNull { entry ->
            val p = entry.slot.layoutParams ?: return@mapNotNull null
            OverlayRect(p.x, p.y, p.width, p.height)
        }
        val (placedX, placedY) = OverlayPlacement.findNonOverlappingPosition(
            width = fitW,
            height = totalH,
            existing = existingRects,
            screenW = screenW,
            screenH = screenH,
            baseX = savedX,
            baseY = savedY,
            marginX = marginX(),
            marginTop = marginTop(),
            marginBottom = marginBottom(),
            gapPx = dp(8),
        )
        val params = WindowManager.LayoutParams(
            fitW,
            totalH,
            overlayType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = placedX
            y = placedY
        }

        val slot = OverlaySlot(context, windowManager, "overlay")
        val callbacks = object : OverlayHostCallbacks {
            override fun onMoveOverlayBy(deltaX: Float, deltaY: Float) = moveBy(deltaX, deltaY, entryId)
            override fun onHideOverlay(queueEntryId: String) = hide(queueEntryId.ifBlank { entryId })
            override fun onOverlayPresented(queueEntryId: String) {
                RadioBridgePlugin.emitRawEvent("overlay:presented", JSONObject().put("queueEntryId", queueEntryId).toString())
            }
            override fun onClipMuteToggle(mediaId: String) {
                mainHandler.post {
                    val entry = entries[entryId]
                    if (entry != null) {
                        entry.userMuted = !entry.userMuted
                        val targetClipId = mediaId.ifBlank { entry.clipId }
                        if (targetClipId.isNotBlank()) {
                            AndroidNotificationAudioPlayer.setClipMuted(
                                targetClipId,
                                entry.userMuted || entry.miniMode,
                            )
                        }
                    }
                    RadioBridgePlugin.emitRawEvent("overlay:clip_mute_toggle", JSONObject().put("mediaId", mediaId).toString())
                }
            }
            override fun onOverlayVoteSkip(queueEntryId: String) {
                if (queueEntryId.isNotBlank()) {
                    RadioBridgePlugin.emitOverlayVoteSkip(queueEntryId)
                }
            }
            override fun onResizeOverlay(width: Int, height: Int) = resize(width, height, hudScale, entryId)
            override fun onSetMiniMode(enabled: Boolean, widthDp: Int?, heightDp: Int?) =
                setMiniMode(enabled, widthDp, heightDp, hudScale, entryId)
        }
        val webView = slot.ensureAttached(params, callbacks)
        val created = MediaEntry(entryId = entryId, slot = slot, lastAspect = aspect, slotIndex = slotIndex)
        entries[entryId] = created
        webView.setOnTouchListener(
            OverlayTouchDragListener(
                touchSlopPx = ViewConfiguration.get(context).scaledTouchSlop,
                currentPosition = { created.slot.layoutParams?.let { it.x to it.y } },
                onDragMove = { startX, startY, dx, dy -> moveToDragged(created, startX, startY, dx, dy) },
                onDragEnd = { persistPosition(created) },
            ),
        )
        return created
    }

    private fun applySize(entry: MediaEntry, screenW: Int, screenH: Int, hudScale: Float) {
        val view = entry.slot.webView ?: return
        val params = entry.slot.layoutParams ?: return
        val (fitW, fitH) = OverlayBounds.computeFittedSize(
            entry.lastAspect.first,
            entry.lastAspect.second,
            screenW,
            screenH,
            hudScale,
        )
        val nextW = fitW
        val nextH = fitH + dp(32)
        val (nextX, nextY) = if (!entry.userMoved) {
            val otherRects = entries.values
                .filter { it.entryId != entry.entryId }
                .mapNotNull { other ->
                    val p = other.slot.layoutParams ?: return@mapNotNull null
                    OverlayRect(p.x, p.y, p.width, p.height)
                }
            val currentRect = OverlayRect(params.x, params.y, nextW, nextH)
            if (otherRects.any { currentRect.overlapArea(it) > 0L }) {
                OverlayPlacement.findNonOverlappingPosition(
                    nextW, nextH, otherRects, screenW, screenH,
                    params.x, params.y, marginX(), marginTop(), marginBottom(), dp(8),
                )
            } else {
                OverlayBounds.clampRange(params.x, nextW, screenW, marginX(), marginX()) to
                    OverlayBounds.clampRange(params.y, nextH, screenH, marginTop(), marginBottom())
            }
        } else {
            OverlayBounds.clampRange(params.x, nextW, screenW, marginX(), marginX()) to
                OverlayBounds.clampRange(params.y, nextH, screenH, marginTop(), marginBottom())
        }
        if (params.width == nextW && params.height == nextH && params.x == nextX && params.y == nextY) {
            return
        }
        params.width = nextW
        params.height = nextH
        params.x = nextX
        params.y = nextY
        try {
            windowManager.updateViewLayout(view, params)
        } catch (err: Exception) {
            Log.e("MediaOverlayPool", "Failed to resize overlay '${entry.entryId}'", err)
        }
    }

    companion object {
        const val MAX_MEDIA_OVERLAYS = 3
        const val CASCADE_STEP_DP = 24
        const val DEFAULT_MINI_WIDTH_DP = 200
        const val DEFAULT_MINI_HEIGHT_DP = 126
        const val MIN_MINI_WIDTH_DP = 100
        const val MIN_MINI_HEIGHT_DP = 64

        fun computeMiniDimensionsPxFromCurrent(
            preMiniWidthPx: Int,
            preMiniHeightPx: Int,
            aspectRatio: Double,
            density: Float,
            screenW: Int,
            screenH: Int,
            marginX: Int,
            marginTop: Int,
            marginBottom: Int,
        ): Pair<Int, Int> {
            val safeDensity = if (density > 0f && density.isFinite()) density else 1f
            val r = (if (aspectRatio.isFinite() && aspectRatio > 0.0) aspectRatio else 16.0 / 9.0)
                .coerceIn(0.35, 3.0)
            val miniChromePx = (24 * safeDensity).toInt()
            val normalChromePx = (32 * safeDensity).toInt()
            val preStageW = preMiniWidthPx.coerceAtLeast(1)
            val preStageH = (preMiniHeightPx - normalChromePx).coerceAtLeast(1)
            // Always scale strictly smaller than the current window (~42% of current stage),
            // clamped between 56dp..108dp per axis while preserving exact video aspect ratio.
            val minStagePx = (56 * safeDensity).toInt().coerceAtLeast(1)
            val maxStagePx = (108 * safeDensity).toInt().coerceAtLeast(minStagePx)
            val capW = (preStageW * 0.55).toInt().coerceAtLeast(minStagePx).coerceAtMost(maxStagePx)
            val capH = (preStageH * 0.55).toInt().coerceAtLeast(minStagePx).coerceAtMost(maxStagePx)
            var stageW = (preStageW * 0.42).coerceAtLeast(minStagePx.toDouble()).coerceAtMost(capW.toDouble())
            var stageH = stageW / r
            if (stageH > capH) {
                stageH = capH.toDouble()
                stageW = stageH * r
            }
            if (stageW < minStagePx && stageH < capH) {
                stageW = minStagePx.toDouble().coerceAtMost(capW.toDouble())
                stageH = (stageW / r).coerceAtMost(capH.toDouble())
            }
            val maxScreenW = (screenW - marginX * 2).coerceAtLeast(1)
            val maxScreenH = (screenH - marginTop - marginBottom).coerceAtLeast(1)
            val finalW = kotlin.math.round(stageW).toInt().coerceIn(1, maxScreenW)
            val finalH = (kotlin.math.round(stageH).toInt() + miniChromePx).coerceIn(1, maxScreenH)
            return finalW to finalH
        }

        fun computeMiniDimensionsDpForAspect(aspectRatio: Double): Pair<Int, Int> {
            val targetStageArea = 20_000.0
            val miniChromeDp = 26.0
            val r = (if (aspectRatio.isFinite() && aspectRatio > 0.0) aspectRatio else 16.0 / 9.0)
                .coerceIn(0.35, 3.0)
            var stageW = kotlin.math.sqrt(targetStageArea * r).coerceIn(110.0, 260.0)
            val stageH = (stageW / r).coerceIn(80.0, 260.0)
            stageW = (stageH * r).coerceIn(110.0, 260.0)
            return kotlin.math.round(stageW).toInt() to kotlin.math.round(stageH + miniChromeDp).toInt()
        }

        fun computeMiniDimensionsPx(
            widthDp: Int?,
            heightDp: Int?,
            density: Float,
            screenW: Int,
            screenH: Int,
            marginX: Int,
            marginTop: Int,
            marginBottom: Int,
        ): Pair<Int, Int> {
            val safeDensity = if (density > 0f && density.isFinite()) density else 1f
            val targetWDp = if (widthDp != null && widthDp > 0) widthDp else DEFAULT_MINI_WIDTH_DP
            val targetHDp = if (heightDp != null && heightDp > 0) heightDp else DEFAULT_MINI_HEIGHT_DP
            val minW = (MIN_MINI_WIDTH_DP * safeDensity).toInt().coerceAtLeast(1)
            val minH = (MIN_MINI_HEIGHT_DP * safeDensity).toInt().coerceAtLeast(1)
            val maxW = (screenW - marginX * 2).coerceAtLeast(minW)
            val maxH = (screenH - marginTop - marginBottom).coerceAtLeast(minH)
            val w = (targetWDp * safeDensity).toInt().coerceIn(minW, maxW)
            val h = (targetHDp * safeDensity).toInt().coerceIn(minH, maxH)
            return w to h
        }

        fun effectiveMaxOverlays(isLowRam: Boolean): Int = if (isLowRam) 1 else MAX_MEDIA_OVERLAYS

        fun evictOverflowKeys(keys: List<String>, maxRemaining: Int): List<String> {
            val safeMax = maxRemaining.coerceAtLeast(0)
            val overflow = keys.size - safeMax
            return if (overflow > 0) keys.take(overflow) else emptyList()
        }

        fun cascadeOffsetDp(slotIndex: Int): Int = (slotIndex.coerceAtLeast(0) % MAX_MEDIA_OVERLAYS) * CASCADE_STEP_DP
    }
}
