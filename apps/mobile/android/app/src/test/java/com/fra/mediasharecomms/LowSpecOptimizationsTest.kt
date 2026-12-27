package com.fra.mediasharecomms

import android.content.ComponentCallbacks2
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LowSpecOptimizationsTest {
    @Test
    fun capsConcurrentMediaOverlaysOnLowRamDevices() {
        assertEquals(3, MediaOverlayPool.MAX_MEDIA_OVERLAYS)
        assertEquals(3, MediaOverlayPool.effectiveMaxOverlays(isLowRam = false))
        assertEquals(1, MediaOverlayPool.effectiveMaxOverlays(isLowRam = true))
        assertEquals(listOf("a", "b"), MediaOverlayPool.evictOverflowKeys(listOf("a", "b"), maxRemaining = 0))
    }

    @Test
    @Suppress("DEPRECATION")
    fun trimsWebViewCachesOnExpectedMemoryLevels() {
        assertTrue(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN))
        assertTrue(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW))
        assertTrue(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL))
        assertTrue(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND))
        assertTrue(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_MODERATE))
        assertTrue(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_COMPLETE))

        assertFalse(DeviceHelpers.shouldTrimWebViewCaches(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE))
        assertFalse(DeviceHelpers.shouldTrimWebViewCaches(0))
    }

    @Test
    fun computesThumbnailSampleSizeForReduced480x270Bounds() {
        assertEquals(480, NotificationThumbnailLoader.MAX_WIDTH)
        assertEquals(270, NotificationThumbnailLoader.MAX_HEIGHT)
        assertEquals(1, NotificationThumbnailLoader.computeInSampleSize(480, 270, 480, 270))
        assertEquals(1, NotificationThumbnailLoader.computeInSampleSize(640, 360, 480, 270))
        assertEquals(2, NotificationThumbnailLoader.computeInSampleSize(1280, 720, 480, 270))
        assertEquals(4, NotificationThumbnailLoader.computeInSampleSize(1920, 1080, 480, 270))
        assertEquals(8, NotificationThumbnailLoader.computeInSampleSize(3840, 2160, 480, 270))
    }

    @Test
    fun boundsOverlaySlotPendingQueueAndDropsLiveChunksAndLevelsFirst() {
        val pending = mutableListOf<Pair<String, String>>()
        OverlaySlot.enqueuePendingEvent(pending, "ui:hud_scale", """{"scale":1.0}""")
        OverlaySlot.enqueuePendingEvent(pending, "overlay:command", """{"type":"prepare","id":"1"}""")
        OverlaySlot.enqueuePendingEvent(pending, "overlay:command", """{"type":"start","id":"1"}""")
        OverlaySlot.enqueuePendingEvent(pending, "overlay:command", """{"type":"set_audio","muted":false}""")
        OverlaySlot.enqueuePendingEvent(pending, "overlay:command", """{"type":"live_chunk","seq":1}""")
        OverlaySlot.enqueuePendingEvent(pending, "chat_overlay:live_voice", """{"action":"level","level":0.5}""")
        while (pending.size < OverlaySlot.MAX_PENDING_EVENTS) {
            OverlaySlot.enqueuePendingEvent(pending, "chat_overlay:message", """{"id":"${pending.size}"}""")
        }

        // First overflow must evict the oldest droppable live_chunk, leaving level and critical events.
        OverlaySlot.enqueuePendingEvent(pending, "chat_overlay:message", """{"id":"overflow-1"}""")
        assertEquals(OverlaySlot.MAX_PENDING_EVENTS, pending.size)
        assertFalse(pending.any { it.second.contains(""""type":"live_chunk"""") })
        assertTrue(pending.any { it.second.contains(""""action":"level"""") })

        // Second overflow must evict the droppable live-voice level tick next.
        OverlaySlot.enqueuePendingEvent(pending, "chat_overlay:message", """{"id":"overflow-2"}""")
        assertEquals(OverlaySlot.MAX_PENDING_EVENTS, pending.size)
        assertFalse(pending.any { it.second.contains(""""action":"level"""") })

        // Third overflow has no droppable events, so it drops oldest non-critical chat message while keeping critical events.
        OverlaySlot.enqueuePendingEvent(pending, "chat_overlay:message", """{"id":"overflow-3"}""")
        assertEquals(OverlaySlot.MAX_PENDING_EVENTS, pending.size)
        assertTrue(pending.any { it.first == "ui:hud_scale" })
        assertTrue(pending.any { it.second.contains(""""type":"prepare"""") })
        assertTrue(pending.any { it.second.contains(""""type":"start"""") })
        assertTrue(pending.any { it.second.contains(""""type":"set_audio"""") })
        assertFalse(pending.any { it.second == """{"id":"6"}""" })
        assertTrue(pending.any { it.second == """{"id":"overflow-3"}""" })
    }

    @Test
    fun preservesCriticalPendingEventsWhenQueueIsFullOfCriticalEntries() {
        val pending = mutableListOf<Pair<String, String>>()
        repeat(OverlaySlot.MAX_PENDING_EVENTS) { idx ->
            OverlaySlot.enqueuePendingEvent(pending, "overlay:command", """{"type":"prepare","idx":$idx}""")
        }

        OverlaySlot.enqueuePendingEvent(pending, "overlay:command", """{"type":"live_chunk","seq":99}""")
        OverlaySlot.enqueuePendingEvent(pending, "chat_overlay:live_voice", """{"action":"level","level":0.9}""")
        assertEquals(OverlaySlot.MAX_PENDING_EVENTS, pending.size)
        assertFalse(pending.any { it.second.contains(""""type":"live_chunk"""") })
        assertFalse(pending.any { it.second.contains(""""action":"level"""") })
        assertTrue(pending.first().second.contains(""""idx":0"""))
    }

    @Test
    fun guardsSharedFileSizeAndPreSizesBase64Buffer() {
        assertTrue(ShareIntentParser.isSharedFileSizeAllowed(null))
        assertTrue(ShareIntentParser.isSharedFileSizeAllowed(-1L))
        assertTrue(ShareIntentParser.isSharedFileSizeAllowed(0L))
        assertTrue(ShareIntentParser.isSharedFileSizeAllowed(ShareIntentParser.MAX_SHARED_FILE_BYTES.toLong()))
        assertFalse(ShareIntentParser.isSharedFileSizeAllowed(ShareIntentParser.MAX_SHARED_FILE_BYTES.toLong() + 1L))

        assertEquals(16 * 1024, ShareIntentParser.estimateBase64Capacity(null))
        assertEquals(16 * 1024, ShareIntentParser.estimateBase64Capacity(0L))
        assertEquals(4, ShareIntentParser.estimateBase64Capacity(3L))
        assertEquals(8, ShareIntentParser.estimateBase64Capacity(4L))
        assertEquals((((ShareIntentParser.MAX_SHARED_FILE_BYTES.toLong() + 2L) / 3L) * 4L).toInt(), ShareIntentParser.estimateBase64Capacity(ShareIntentParser.MAX_SHARED_FILE_BYTES.toLong()))
    }

    @Test
    fun slicesAssetMimeTypesEncodingsAndDispatchJsWithoutUriParse() {
        assertEquals("application/javascript", OverlayWebViewFactory.guessMimeType("assets/app.js?v=1#hash"))
        assertEquals("application/octet-stream", OverlayWebViewFactory.guessMimeType("dir.v1/noext"))
        assertEquals("image/svg+xml", OverlayWebViewFactory.guessMimeType("icons/logo.SVG"))
        assertEquals("font/woff2", OverlayWebViewFactory.guessMimeType("fonts/ui.woff2"))
        assertEquals("image/png", OverlayWebViewFactory.guessMimeType("sprite.png"))

        assertEquals("UTF-8", OverlayWebViewFactory.encodingForMimeType("application/javascript"))
        assertEquals("UTF-8", OverlayWebViewFactory.encodingForMimeType("image/svg+xml"))
        assertEquals(null, OverlayWebViewFactory.encodingForMimeType("image/png"))
        assertEquals(null, OverlayWebViewFactory.encodingForMimeType("font/woff2"))

        assertEquals(
            """window.__MSC_ANDROID_EVENT__ && window.__MSC_ANDROID_EVENT__("overlay:command", {"type":"start"});""",
            OverlayWebViewFactory.buildDispatchJs("overlay:command", """{"type":"start"}"""),
        )
    }

    @Test
    fun skipsRedundantForegroundNotificationUpdates() {
        val state = RadioServiceState(active = true, roomName = "General", presence = "online", overlayEnabled = true, mode = RadioMode.HUD)
        assertFalse(RadioForegroundService.shouldUpdateForegroundNotification(isRunning = false, lastNotified = null, next = state))
        assertFalse(RadioForegroundService.shouldUpdateForegroundNotification(isRunning = true, lastNotified = state, next = state.copy()))
        assertTrue(RadioForegroundService.shouldUpdateForegroundNotification(isRunning = true, lastNotified = null, next = state))
        assertTrue(RadioForegroundService.shouldUpdateForegroundNotification(isRunning = true, lastNotified = state, next = state.copy(mode = RadioMode.BACKGROUND)))
    }
}
