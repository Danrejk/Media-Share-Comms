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
}
