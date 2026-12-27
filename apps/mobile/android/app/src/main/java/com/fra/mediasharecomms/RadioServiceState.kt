package com.fra.mediasharecomms

import android.content.Context

enum class RadioMode(val wireName: String) {
    HUD("hud"),
    BACKGROUND("background"),
    DND("dnd"),
    OFF("off");

    companion object {
        fun fromWire(raw: String?): RadioMode =
            entries.firstOrNull { it.wireName == raw } ?: BACKGROUND
    }
}

data class RadioServiceState(
    val active: Boolean = false,
    val roomName: String = "Media Share",
    val presence: String = "online",
    val overlayEnabled: Boolean = true,
    val mode: RadioMode = RadioMode.OFF,
    val radioActive: Boolean = false,
    val radioSummary: String? = null,
    val radioMuted: Boolean = false,
) {
    companion object {
        fun resolveMode(
            active: Boolean,
            presence: String,
            overlayEnabled: Boolean,
            overlayPermitted: Boolean,
        ): RadioMode {
            if (!active) return RadioMode.OFF
            if (presence == "afk") return RadioMode.DND
            return if (overlayEnabled && overlayPermitted) {
                RadioMode.HUD
            } else {
                RadioMode.BACKGROUND
            }
        }
    }
}

object OverlayBounds {
    const val DEFAULT_HUD_SCALE = 0.5f
    const val MIN_HUD_SCALE = 0.25f
    const val MAX_HUD_SCALE = 1.1f

    fun clampHudScale(scale: Float): Float =
        if (scale.isNaN() || scale.isInfinite()) {
            DEFAULT_HUD_SCALE
        } else {
            scale.coerceIn(MIN_HUD_SCALE, MAX_HUD_SCALE)
        }

    fun clampRange(
        value: Int,
        size: Int,
        screenSize: Int,
        minPaddingStart: Int = 0,
        minPaddingEnd: Int = minPaddingStart,
    ): Int {
        val maxPos = (screenSize - size - minPaddingEnd).coerceAtLeast(minPaddingStart)
        return value.coerceIn(minPaddingStart, maxPos)
    }

    fun clampCoordinate(value: Int, size: Int, screenSize: Int, minPadding: Int = 0): Int =
        clampRange(value, size, screenSize, minPadding, minPadding)

    fun computeFittedSize(
        contentWidth: Int,
        contentHeight: Int,
        screenWidth: Int,
        screenHeight: Int,
        hudScale: Float = DEFAULT_HUD_SCALE,
    ): Pair<Int, Int> {
        val safeW = contentWidth.coerceAtLeast(1)
        val safeH = contentHeight.coerceAtLeast(1)
        val safeScale = clampHudScale(hudScale)
        val widthFraction = (0.68f * safeScale).coerceIn(0.24f, 0.92f)
        val maxHeightFraction = (0.45f * safeScale).coerceIn(0.18f, 0.65f)
        val aspect = safeW.toFloat() / safeH.toFloat()
        val maxW = (screenWidth * widthFraction).toInt().coerceAtLeast(140)
        val maxH = (screenHeight * maxHeightFraction).toInt().coerceAtLeast(84)
        var targetW = maxW
        var targetH = (targetW / aspect).toInt()
        if (targetH > maxH) {
            targetH = maxH
            targetW = (targetH * aspect).toInt()
        }
        return targetW.coerceAtLeast(140) to targetH.coerceAtLeast(84)
    }
}

object OverlayPrefs {
    private const val PREFS_NAME = "msc_overlay_prefs"
    private const val KEY_MEDIA_X = "media_x"
    private const val KEY_MEDIA_Y = "media_y"
    private const val KEY_HUD_SCALE = "hud_scale"

    fun loadMediaPosition(context: Context, defaultX: Int, defaultY: Int): Pair<Int, Int> {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return prefs.getInt(KEY_MEDIA_X, defaultX) to prefs.getInt(KEY_MEDIA_Y, defaultY)
    }

    fun saveMediaPosition(context: Context, x: Int, y: Int) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putInt(KEY_MEDIA_X, x)
            .putInt(KEY_MEDIA_Y, y)
            .apply()
    }

    fun loadHudScale(context: Context): Float {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return OverlayBounds.clampHudScale(
            prefs.getFloat(KEY_HUD_SCALE, OverlayBounds.DEFAULT_HUD_SCALE),
        )
    }

    fun saveHudScale(context: Context, scale: Float) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putFloat(KEY_HUD_SCALE, OverlayBounds.clampHudScale(scale))
            .apply()
    }
}
