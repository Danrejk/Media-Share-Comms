package com.fra.mediasharecomms

import android.annotation.SuppressLint
import android.os.Build
import android.view.MotionEvent
import android.view.View
import kotlin.math.roundToInt

object OverlayDragMath {
    fun exceedsTouchSlop(dx: Float, dy: Float, touchSlopPx: Int): Boolean {
        if (touchSlopPx <= 0) {
            return dx != 0f || dy != 0f
        }
        val slopSq = touchSlopPx.toFloat() * touchSlopPx.toFloat()
        return (dx * dx + dy * dy) > slopSq
    }

    fun shouldEmitDragDelta(
        lastRoundedDx: Int,
        lastRoundedDy: Int,
        dx: Float,
        dy: Float,
    ): Boolean = dx.roundToInt() != lastRoundedDx || dy.roundToInt() != lastRoundedDy

    fun computeDraggedPosition(
        startX: Int,
        startY: Int,
        deltaX: Float,
        deltaY: Float,
        width: Int,
        height: Int,
        screenW: Int,
        screenH: Int,
        marginX: Int,
        marginTop: Int,
        marginBottom: Int,
    ): Pair<Int, Int> {
        val nextX = OverlayBounds.clampRange(
            value = startX + deltaX.roundToInt(),
            size = width,
            screenSize = screenW,
            minPaddingStart = marginX,
            minPaddingEnd = marginX,
        )
        val nextY = OverlayBounds.clampRange(
            value = startY + deltaY.roundToInt(),
            size = height,
            screenSize = screenH,
            minPaddingStart = marginTop,
            minPaddingEnd = marginBottom,
        )
        return nextX to nextY
    }
}

class OverlayTouchDragListener(
    private val touchSlopPx: Int,
    private val currentPosition: () -> Pair<Int, Int>?,
    private val onDragMove: (startX: Int, startY: Int, totalDx: Float, totalDy: Float) -> Unit,
    private val onDragEnd: () -> Unit,
) : View.OnTouchListener {
    private var activePointerId: Int = MotionEvent.INVALID_POINTER_ID
    private var downRawX: Float = 0f
    private var downRawY: Float = 0f
    private var startX: Int = 0
    private var startY: Int = 0
    private var lastRoundedDx: Int = Int.MIN_VALUE
    private var lastRoundedDy: Int = Int.MIN_VALUE
    private var isDragging: Boolean = false

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouch(view: View, event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                val pos = currentPosition() ?: return false
                activePointerId = event.getPointerId(0)
                downRawX = event.rawX
                downRawY = event.rawY
                startX = pos.first
                startY = pos.second
                lastRoundedDx = Int.MIN_VALUE
                lastRoundedDy = Int.MIN_VALUE
                isDragging = false
                return false
            }

            MotionEvent.ACTION_MOVE -> {
                if (activePointerId == MotionEvent.INVALID_POINTER_ID) return false
                val pointerIndex = event.findPointerIndex(activePointerId)
                if (pointerIndex < 0) return isDragging
                val (rawX, rawY) = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    event.getRawX(pointerIndex) to event.getRawY(pointerIndex)
                } else {
                    if (pointerIndex != 0) return isDragging
                    event.rawX to event.rawY
                }
                val dx = rawX - downRawX
                val dy = rawY - downRawY
                if (!isDragging) {
                    if (!OverlayDragMath.exceedsTouchSlop(dx, dy, touchSlopPx)) {
                        return false
                    }
                    isDragging = true
                    dispatchCancelToView(view, event)
                }
                if (OverlayDragMath.shouldEmitDragDelta(lastRoundedDx, lastRoundedDy, dx, dy)) {
                    lastRoundedDx = dx.roundToInt()
                    lastRoundedDy = dy.roundToInt()
                    onDragMove(startX, startY, dx, dy)
                }
                return true
            }

            MotionEvent.ACTION_POINTER_UP -> {
                val liftedId = event.getPointerId(event.actionIndex)
                if (liftedId == activePointerId) {
                    val wasDragging = isDragging
                    reset()
                    if (wasDragging) onDragEnd()
                    return wasDragging
                }
                return isDragging
            }

            MotionEvent.ACTION_UP,
            MotionEvent.ACTION_CANCEL,
            -> {
                val wasDragging = isDragging
                reset()
                if (wasDragging) onDragEnd()
                return wasDragging
            }

            else -> return false
        }
    }

    private fun dispatchCancelToView(view: View, source: MotionEvent) {
        val cancelEvent = MotionEvent.obtain(
            source.downTime,
            source.eventTime,
            MotionEvent.ACTION_CANCEL,
            source.x,
            source.y,
            0,
        )
        try {
            view.onTouchEvent(cancelEvent)
        } finally {
            cancelEvent.recycle()
        }
    }

    private fun reset() {
        activePointerId = MotionEvent.INVALID_POINTER_ID
        lastRoundedDx = Int.MIN_VALUE
        lastRoundedDy = Int.MIN_VALUE
        isDragging = false
    }
}
