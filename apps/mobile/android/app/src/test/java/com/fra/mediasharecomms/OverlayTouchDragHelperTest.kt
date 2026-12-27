package com.fra.mediasharecomms

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayTouchDragHelperTest {
    @Test
    fun detectsWhenDeltaExceedsTouchSlop() {
        assertFalse(OverlayDragMath.exceedsTouchSlop(0f, 0f, 16))
        assertFalse(OverlayDragMath.exceedsTouchSlop(12f, 8f, 16))
        assertFalse(OverlayDragMath.exceedsTouchSlop(16f, 0f, 16))
        assertTrue(OverlayDragMath.exceedsTouchSlop(12f, 12f, 16))
        assertTrue(OverlayDragMath.exceedsTouchSlop(0f, -17f, 16))
        assertFalse(OverlayDragMath.exceedsTouchSlop(0f, 0f, 0))
        assertTrue(OverlayDragMath.exceedsTouchSlop(0.5f, 0f, 0))
    }

    @Test
    fun clampsRangeAsymmetrically() {
        assertEquals(84, OverlayBounds.clampRange(10, 300, 2000, minPaddingStart = 84, minPaddingEnd = 72))
        assertEquals(1628, OverlayBounds.clampRange(2500, 300, 2000, minPaddingStart = 84, minPaddingEnd = 72))
        assertEquals(500, OverlayBounds.clampRange(500, 300, 2000, minPaddingStart = 84, minPaddingEnd = 72))
        assertEquals(84, OverlayBounds.clampRange(100, 2200, 2000, minPaddingStart = 84, minPaddingEnd = 72))
    }

    @Test
    fun computesDraggedPositionWithRoundingAndBounds() {
        val moved = OverlayDragMath.computeDraggedPosition(
            startX = 100,
            startY = 200,
            deltaX = 45.6f,
            deltaY = -30.4f,
            width = 360,
            height = 240,
            screenW = 1080,
            screenH = 2400,
            marginX = 24,
            marginTop = 84,
            marginBottom = 72,
        )
        assertEquals(146 to 170, moved)

        val clampedMin = OverlayDragMath.computeDraggedPosition(
            startX = 40,
            startY = 100,
            deltaX = -200f,
            deltaY = -300f,
            width = 360,
            height = 240,
            screenW = 1080,
            screenH = 2400,
            marginX = 24,
            marginTop = 84,
            marginBottom = 72,
        )
        assertEquals(24 to 84, clampedMin)

        val clampedMax = OverlayDragMath.computeDraggedPosition(
            startX = 600,
            startY = 2000,
            deltaX = 900f,
            deltaY = 900f,
            width = 360,
            height = 240,
            screenW = 1080,
            screenH = 2400,
            marginX = 24,
            marginTop = 84,
            marginBottom = 72,
        )
        assertEquals(696 to 2088, clampedMax)

        val oversized = OverlayDragMath.computeDraggedPosition(
            startX = 0,
            startY = 0,
            deltaX = 500f,
            deltaY = 500f,
            width = 1200,
            height = 2500,
            screenW = 1080,
            screenH = 2400,
            marginX = 24,
            marginTop = 84,
            marginBottom = 72,
        )
        assertEquals(24 to 84, oversized)
    }

    @Test
    fun deduplicatesRoundedDragDeltas() {
        assertTrue(OverlayDragMath.shouldEmitDragDelta(Int.MIN_VALUE, Int.MIN_VALUE, 0f, 0f))
        assertFalse(OverlayDragMath.shouldEmitDragDelta(10, 20, 10.4f, 19.6f))
        assertTrue(OverlayDragMath.shouldEmitDragDelta(10, 20, 10.6f, 20.0f))
        assertTrue(OverlayDragMath.shouldEmitDragDelta(10, 20, 10.0f, 21.0f))
    }
}
