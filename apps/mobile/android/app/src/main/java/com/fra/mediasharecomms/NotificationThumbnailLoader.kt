package com.fra.mediasharecomms

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.os.Build
import android.util.Log
import android.util.LruCache
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL

object NotificationThumbnailLoader {
    internal const val MAX_WIDTH = 480
    internal const val MAX_HEIGHT = 270
    private const val MAX_IMAGE_BYTES = 4 * 1024 * 1024
    private const val MAX_CACHE_KB = 1024
    private const val TIMEOUT_MS = 4000

    private val cacheLock = Any()

    // Lazy initialization keeps JVM unit tests calling computeInSampleSize off Android LruCache stubs.
    @Volatile
    private var thumbnailCache: LruCache<String, Bitmap>? = null

    private fun getCache(): LruCache<String, Bitmap> =
        thumbnailCache ?: synchronized(cacheLock) {
            thumbnailCache ?: object : LruCache<String, Bitmap>(MAX_CACHE_KB) {
                override fun sizeOf(key: String, value: Bitmap): Int =
                    (value.allocationByteCount / 1024).coerceAtLeast(1)
            }.also { thumbnailCache = it }
        }

    fun clearCache() {
        thumbnailCache?.evictAll()
    }

    fun computeInSampleSize(srcW: Int, srcH: Int, reqW: Int, reqH: Int): Int {
        if (srcW <= 0 || srcH <= 0 || reqW <= 0 || reqH <= 0) {
            return 1
        }
        var inSampleSize = 1
        if (srcH > reqH || srcW > reqW) {
            val halfH = srcH / 2
            val halfW = srcW / 2
            while ((halfH / inSampleSize) >= reqH && (halfW / inSampleSize) >= reqW) {
                inSampleSize *= 2
            }
        }
        return inSampleSize
    }

    fun loadThumbnail(
        mediaUrl: String,
        mediaType: String,
        skipRemoteVideoFrame: Boolean = false,
    ): Bitmap? {
        if (!mediaUrl.startsWith("https://") && !mediaUrl.startsWith("http://")) {
            return null
        }
        val normalizedType = mediaType.lowercase()
        if (normalizedType == "video" && skipRemoteVideoFrame) {
            return null
        }
        val cacheKey = "$normalizedType|$mediaUrl"
        val cache = getCache()
        cache.get(cacheKey)?.let { cached ->
            if (!cached.isRecycled) {
                return cached
            }
            cache.remove(cacheKey)
        }
        return try {
            val bitmap = when (normalizedType) {
                "image", "gif" -> fetchImageBitmap(mediaUrl)
                "video" -> extractVideoFrame(mediaUrl)
                else -> null
            }
            if (bitmap != null && !bitmap.isRecycled) {
                cache.put(cacheKey, bitmap)
            }
            bitmap
        } catch (err: Exception) {
            Log.w("NotifThumbLoader", "Thumbnail fetch failed for $mediaType", err)
            null
        }
    }

    private fun fetchImageBitmap(urlStr: String): Bitmap? {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            instanceFollowRedirects = true
        }
        return try {
            if (conn.responseCode !in 200..299) return null
            val bytes = conn.inputStream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MAX_IMAGE_BYTES) return null
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            }
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            val opts = BitmapFactory.Options().apply {
                inSampleSize = computeInSampleSize(bounds.outWidth, bounds.outHeight, MAX_WIDTH, MAX_HEIGHT)
                inPreferredConfig = Bitmap.Config.RGB_565
            }
            val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
            scaleDown(decoded)
        } finally {
            conn.disconnect()
        }
    }

    private fun extractVideoFrame(urlStr: String): Bitmap? {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(urlStr, HashMap())
            val frame = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                retriever.getScaledFrameAtTime(
                    500_000L,
                    MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
                    MAX_WIDTH,
                    MAX_HEIGHT,
                ) ?: retriever.getScaledFrameAtTime(
                    0L,
                    MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
                    MAX_WIDTH,
                    MAX_HEIGHT,
                )
            } else {
                retriever.getFrameAtTime(500_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
            } ?: return null
            scaleDown(frame)
        } finally {
            runCatching { retriever.release() }
        }
    }

    private fun scaleDown(bitmap: Bitmap): Bitmap {
        val w = bitmap.width
        val h = bitmap.height
        if (w <= MAX_WIDTH && h <= MAX_HEIGHT) return bitmap
        val ratio = minOf(MAX_WIDTH.toFloat() / w, MAX_HEIGHT.toFloat() / h)
        val targetW = (w * ratio).toInt().coerceAtLeast(1)
        val targetH = (h * ratio).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(bitmap, targetW, targetH, true)
        if (scaled !== bitmap) bitmap.recycle()
        return scaled
    }
}
