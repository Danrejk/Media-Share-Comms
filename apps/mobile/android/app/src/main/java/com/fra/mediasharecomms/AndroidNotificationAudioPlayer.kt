package com.fra.mediasharecomms

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.util.Base64
import android.util.Log
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Plays Android SFX and remote media/voice audio tracks on the Notification volume
 * stream (`USAGE_NOTIFICATION`) instead of the Media stream (`STREAM_MUSIC`).
 */
object AndroidNotificationAudioPlayer {
    private const val TAG = "NotifAudioPlayer"
    private const val MAX_ACTIVE_EFFECTS = 6

    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "msc-notif-audio").apply { isDaemon = true }
    }
    private val activeEffects = ConcurrentHashMap.newKeySet<MediaPlayer>()
    private val activeTracks = ConcurrentHashMap<String, ManagedTrack>()
    private val mutedClipIds = ConcurrentHashMap.newKeySet<String>()

    private class ManagedTrack(
        val player: MediaPlayer,
        val clipId: String? = null,
        @Volatile var prepared: Boolean = false,
        @Volatile var released: Boolean = false,
        @Volatile var volume: Float = 1f,
        @Volatile var muted: Boolean = false,
        @Volatile var pendingSeekMs: Int = 0,
        @Volatile var pendingRate: Float = 1f,
    )

    private fun isEffectivelyMuted(managed: ManagedTrack): Boolean =
        managed.muted || (!managed.clipId.isNullOrBlank() && mutedClipIds.contains(managed.clipId))

    fun setClipMuted(clipId: String, muted: Boolean) {
        if (clipId.isBlank()) return
        if (muted) {
            mutedClipIds.add(clipId)
        } else {
            mutedClipIds.remove(clipId)
        }
        executor.execute {
            for (managed in activeTracks.values) {
                if (managed.released || managed.clipId != clipId) continue
                val effVol = if (isEffectivelyMuted(managed)) 0f else managed.volume
                runCatching { managed.player.setVolume(effVol, effVol) }
            }
        }
    }

    fun clearClipMuted(clipId: String) {
        if (clipId.isBlank()) return
        mutedClipIds.remove(clipId)
    }

    private fun notificationSfxAttributes(): AudioAttributes =
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()

    private fun notificationMediaAttributes(): AudioAttributes =
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()

    private fun clamp01(value: Float): Float =
        if (value.isNaN() || value.isInfinite()) 1f else value.coerceIn(0f, 1f)

    fun playAssetEffect(context: Context, rawAssetRef: String, volume: Float) {
        val appCtx = context.applicationContext
        val clampedVol = clamp01(volume)
        if (clampedVol <= 0.001f || rawAssetRef.isBlank()) return
        executor.execute {
            if (activeEffects.size >= MAX_ACTIVE_EFFECTS) {
                val oldest = activeEffects.firstOrNull()
                if (oldest != null) {
                    activeEffects.remove(oldest)
                    safeRelease(oldest)
                }
            }
            val player = MediaPlayer()
            try {
                player.setAudioAttributes(notificationSfxAttributes())
                if (!bindAssetOrDataSource(appCtx, player, rawAssetRef)) {
                    safeRelease(player)
                    return@execute
                }
                player.setVolume(clampedVol, clampedVol)
                activeEffects.add(player)
                player.setOnCompletionListener { mp ->
                    activeEffects.remove(mp)
                    safeRelease(mp)
                }
                player.setOnErrorListener { mp, _, _ ->
                    activeEffects.remove(mp)
                    safeRelease(mp)
                    true
                }
                player.setOnPreparedListener { mp ->
                    runCatching { mp.start() }.onFailure {
                        activeEffects.remove(mp)
                        safeRelease(mp)
                    }
                }
                player.prepareAsync()
            } catch (err: Exception) {
                Log.w(TAG, "Failed to play notification effect: $rawAssetRef", err)
                activeEffects.remove(player)
                safeRelease(player)
            }
        }
    }

    fun playTrack(
        trackId: String,
        url: String,
        volume: Float,
        muted: Boolean,
        startMs: Int = 0,
        clipId: String? = null,
    ) {
        if (trackId.isBlank() || url.isBlank()) return
        executor.execute {
            stopTrackInternal(trackId)
            val player = MediaPlayer()
            val normalizedClipId = clipId?.ifBlank { null }
            val managed = ManagedTrack(
                player = player,
                clipId = normalizedClipId,
                volume = clamp01(volume),
                muted = muted,
                pendingSeekMs = startMs.coerceAtLeast(0),
            )
            activeTracks[trackId] = managed
            try {
                player.setAudioAttributes(notificationMediaAttributes())
                player.setDataSource(url)
                val initialVol = if (isEffectivelyMuted(managed)) 0f else clamp01(volume)
                player.setVolume(initialVol, initialVol)
                player.setOnCompletionListener {
                    if (activeTracks[trackId] === managed) {
                        activeTracks.remove(trackId)
                    }
                    managed.released = true
                    safeRelease(player)
                }
                player.setOnErrorListener { _, _, _ ->
                    if (activeTracks[trackId] === managed) {
                        activeTracks.remove(trackId)
                    }
                    managed.released = true
                    safeRelease(player)
                    true
                }
                player.setOnPreparedListener { mp ->
                    if (managed.released || activeTracks[trackId] !== managed) {
                        safeRelease(mp)
                        return@setOnPreparedListener
                    }
                    managed.prepared = true
                    val effVol = if (isEffectivelyMuted(managed)) 0f else managed.volume
                    runCatching { mp.setVolume(effVol, effVol) }
                    if (managed.pendingSeekMs > 50) {
                        runCatching { mp.seekTo(managed.pendingSeekMs) }
                    }
                    if (managed.pendingRate != 1f) {
                        applyRate(mp, managed.pendingRate)
                    }
                    runCatching { mp.start() }.onFailure {
                        activeTracks.remove(trackId)
                        managed.released = true
                        safeRelease(mp)
                    }
                }
                player.prepareAsync()
            } catch (err: Exception) {
                Log.w(TAG, "Failed to start notification track '$trackId'", err)
                if (activeTracks[trackId] === managed) {
                    activeTracks.remove(trackId)
                }
                managed.released = true
                safeRelease(player)
            }
        }
    }

    fun updateTrack(
        trackId: String,
        volume: Float?,
        muted: Boolean?,
        seekMs: Int?,
        playbackRate: Float?,
    ) {
        if (trackId.isBlank()) return
        executor.execute {
            val managed = activeTracks[trackId] ?: return@execute
            if (managed.released) return@execute
            if (volume != null) managed.volume = clamp01(volume)
            if (muted != null) managed.muted = muted
            val effVol = if (isEffectivelyMuted(managed)) 0f else managed.volume
            runCatching { managed.player.setVolume(effVol, effVol) }
            if (seekMs != null && seekMs >= 0) {
                managed.pendingSeekMs = seekMs
                if (managed.prepared) {
                    runCatching { managed.player.seekTo(seekMs) }
                }
            }
            if (playbackRate != null && playbackRate.isFinite() && playbackRate > 0.25f) {
                val safeRate = playbackRate.coerceIn(0.5f, 2.0f)
                managed.pendingRate = safeRate
                if (managed.prepared) {
                    applyRate(managed.player, safeRate)
                }
            }
        }
    }

    fun stopTrack(trackId: String) {
        if (trackId.isBlank()) return
        executor.execute {
            stopTrackInternal(trackId)
        }
    }

    fun stopAll() {
        executor.execute {
            for (key in activeTracks.keys.toList()) {
                stopTrackInternal(key)
            }
            for (mp in activeEffects.toList()) {
                activeEffects.remove(mp)
                safeRelease(mp)
            }
        }
    }

    private fun stopTrackInternal(trackId: String) {
        val prev = activeTracks.remove(trackId) ?: return
        prev.released = true
        safeRelease(prev.player)
    }

    private fun applyRate(player: MediaPlayer, rate: Float) {
        runCatching {
            val params: PlaybackParams = player.playbackParams
            params.speed = rate
            player.playbackParams = params
        }
    }

    private fun bindAssetOrDataSource(
        context: Context,
        player: MediaPlayer,
        rawRef: String,
    ): Boolean {
        val trimmed = rawRef.trim()
        if (trimmed.startsWith("data:", ignoreCase = true)) {
            val commaIdx = trimmed.indexOf(',')
            if (commaIdx <= 0) return false
            val meta = trimmed.substring(5, commaIdx)
            if (!meta.contains(";base64", ignoreCase = true)) return false
            val bytes = runCatching {
                Base64.decode(trimmed.substring(commaIdx + 1), Base64.DEFAULT)
            }.getOrNull() ?: return false
            val cacheFile = File(context.cacheDir, "notif_sfx_${trimmed.hashCode().toUInt()}.mp3")
            if (!cacheFile.exists() || cacheFile.length() != bytes.size.toLong()) {
                runCatching { cacheFile.writeBytes(bytes) }.onFailure { return false }
            }
            player.setDataSource(cacheFile.absolutePath)
            return true
        }

        val cleaned = trimmed
            .removePrefix("https://localhost/")
            .removePrefix("http://localhost/")
            .trimStart('/')
            .substringBefore('?')
            .substringBefore('#')
        if (cleaned.isBlank()) return false
        val assetPath = if (cleaned.startsWith("public/")) cleaned else "public/$cleaned"

        return try {
            context.assets.openFd(assetPath).use { afd ->
                player.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            }
            true
        } catch (_: Exception) {
            // Fallback when asset is compressed inside the APK
            runCatching {
                val safeName = assetPath.replace('/', '_').replace("..", "_")
                val cacheFile = File(context.cacheDir, "notif_asset_$safeName")
                if (!cacheFile.exists() || cacheFile.length() == 0L) {
                    context.assets.open(assetPath).use { input ->
                        cacheFile.outputStream().use { output -> input.copyTo(output) }
                    }
                }
                player.setDataSource(cacheFile.absolutePath)
                true
            }.getOrDefault(false)
        }
    }

    private fun safeRelease(player: MediaPlayer) {
        runCatching {
            if (player.isPlaying) {
                player.stop()
            }
        }
        runCatching { player.reset() }
        runCatching { player.release() }
    }
}
