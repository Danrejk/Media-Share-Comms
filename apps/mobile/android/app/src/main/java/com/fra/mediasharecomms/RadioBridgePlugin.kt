package com.fra.mediasharecomms

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject

@CapacitorPlugin(name = "RadioBridge")
class RadioBridgePlugin : Plugin() {
    override fun load() {
        super.load()
        activeInstance = this
    }

    override fun handleOnDestroy() {
        if (activeInstance === this) {
            activeInstance = null
        }
        AndroidNotificationAudioPlayer.stopAll()
        super.handleOnDestroy()
    }

    @PluginMethod
    fun checkOverlayPermission(call: PluginCall) {
        call.resolve(JSObject().put("granted", DeviceHelpers.canDrawOverlays(context)))
    }

    @PluginMethod
    fun requestOverlayPermission(call: PluginCall) {
        DeviceHelpers.openOverlaySettings(context)
        call.resolve()
    }

    @PluginMethod
    fun requestRuntimePermissions(call: PluginCall) {
        DeviceHelpers.requestRuntimePermissions(context, activity)
        call.resolve()
    }

    @PluginMethod
    fun openBatterySettings(call: PluginCall) {
        DeviceHelpers.openBatterySettings(context)
        call.resolve()
    }

    @PluginMethod
    fun startRadioService(call: PluginCall) = updateRadioService(call)

    @PluginMethod
    fun updateRadioService(call: PluginCall) {
        val active = call.getBoolean("active", true) ?: true
        if (!active) {
            RadioForegroundService.stop(context)
            call.resolve()
            return
        }
        RadioForegroundService.startOrUpdate(
            context,
            RadioServiceState(
                active = true,
                roomName = call.getString("roomName") ?: "Media Share",
                presence = call.getString("presence") ?: "online",
                overlayEnabled = call.getBoolean("overlayEnabled", true) ?: true,
                mode = RadioMode.fromWire(call.getString("mode")),
                radioActive = call.getBoolean("radioActive", false) ?: false,
                radioSummary = call.getString("radioSummary"),
                radioMuted = call.getBoolean("radioMuted", false) ?: false,
            ),
        )
        if (MainActivity.isActivityAlive) {
            RadioForegroundService.stopHeadlessHost()
        }
        call.resolve()
    }

    @PluginMethod
    fun stopRadioService(call: PluginCall) {
        RadioForegroundService.stop(context)
        call.resolve()
    }

    @PluginMethod
    fun postNotification(call: PluginCall) {
        RadioNotificationBuilder.postEventNotification(
            context = context,
            id = call.getString("id") ?: System.currentTimeMillis().toString(),
            title = call.getString("title") ?: "Media Share Comms",
            body = call.getString("body") ?: "",
            silent = call.getBoolean("silent", true) ?: true,
            mediaUrl = call.getString("mediaUrl"),
            mediaType = call.getString("mediaType"),
            previewPayloadJson = call.getObject("previewPayload")?.toString(),
        )
        call.resolve()
    }

    @PluginMethod
    fun consumePendingPreview(call: PluginCall) {
        val pending = pendingPreviewJson
        pendingPreviewJson = null
        val result = JSObject()
        result.put("payload", if (pending != null) JSObject(pending) else JSONObject.NULL)
        call.resolve(result)
    }

    @PluginMethod
    fun triggerHaptic(call: PluginCall) {
        DeviceHelpers.triggerHaptic(context, call.getString("style") ?: "click")
        call.resolve()
    }

    @PluginMethod
    fun consumePendingShare(call: PluginCall) {
        val pending = pendingShareJson
        pendingShareJson = null
        val result = JSObject()
        result.put("share", if (pending != null) JSObject(pending.toString()) else JSONObject.NULL)
        call.resolve(result)
    }

    @PluginMethod
    fun showOverlay(call: PluginCall) {
        call.getObject("payload")?.toString()?.let { ensureOverlayManager().showMediaOverlay(it) }
        call.resolve()
    }

    @PluginMethod
    fun hideOverlay(call: PluginCall) {
        RadioForegroundService.overlays?.hideMediaOverlay(call.getString("expectedQueueEntryId"))
        call.resolve()
    }

    @PluginMethod
    fun moveOverlayBy(call: PluginCall) {
        val dx = call.getDouble("deltaX", 0.0) ?: 0.0
        val dy = call.getDouble("deltaY", 0.0) ?: 0.0
        RadioForegroundService.overlays?.moveMediaBy(dx.toFloat(), dy.toFloat())
        call.resolve()
    }

    @PluginMethod
    fun resizeOverlay(call: PluginCall) {
        val w = call.getInt("width", 0) ?: 0
        val h = call.getInt("height", 0) ?: 0
        if (w > 0 && h > 0) {
            RadioForegroundService.overlays?.resizeMediaOverlay(w, h)
        }
        call.resolve()
    }

    @PluginMethod
    fun sendOverlayCommand(call: PluginCall) {
        call.getObject("command")?.toString()?.let { RadioForegroundService.overlays?.sendMediaCommand(it) }
        call.resolve()
    }

    @PluginMethod
    fun notifyOverlayPresented(call: PluginCall) = call.resolve()

    @PluginMethod
    fun notifyClipMuteToggle(call: PluginCall) = call.resolve()

    @PluginMethod
    fun notifyOverlayVoteSkip(call: PluginCall) {
        val queueEntryId = call.getString("queueEntryId").orEmpty()
        if (queueEntryId.isNotBlank()) {
            emitOverlayVoteSkip(queueEntryId)
        }
        call.resolve()
    }

    @PluginMethod
    fun setOverlayMiniMode(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        val width = call.getInt("width")
        val height = call.getInt("height")
        RadioForegroundService.overlays?.setOverlayMiniMode(enabled, width, height)
        call.resolve()
    }

    @PluginMethod
    fun pushChatOverlay(call: PluginCall) {
        call.getObject("payload")?.toString()?.let { ensureOverlayManager().pushChatOverlay(it) }
        call.resolve()
    }

    @PluginMethod
    fun hideChatOverlay(call: PluginCall) {
        RadioForegroundService.overlays?.hideChatOverlay()
        call.resolve()
    }

    @PluginMethod
    fun pushChatLiveVoice(call: PluginCall) {
        call.getObject("payload")?.toString()?.let { ensureOverlayManager().pushChatLiveVoice(it) }
        call.resolve()
    }

    @PluginMethod
    fun pushToastOverlay(call: PluginCall) {
        call.getObject("payload")?.toString()?.let { ensureOverlayManager().pushToastOverlay(it) }
        call.resolve()
    }

    @PluginMethod
    fun hideToastOverlay(call: PluginCall) {
        RadioForegroundService.overlays?.hideToastOverlay()
        call.resolve()
    }

    @PluginMethod
    fun pushSubscribeOverlay(call: PluginCall) {
        call.getObject("payload")?.toString()?.let { ensureOverlayManager().pushSubscribeOverlay(it) }
        call.resolve()
    }

    @PluginMethod
    fun hideSubscribeOverlay(call: PluginCall) {
        RadioForegroundService.overlays?.hideSubscribeOverlay()
        call.resolve()
    }

    @PluginMethod
    fun pushInviteOverlay(call: PluginCall) {
        call.getObject("payload")?.toString()?.let { ensureOverlayManager().pushInviteOverlay(it) }
        call.resolve()
    }

    @PluginMethod
    fun hideInviteOverlay(call: PluginCall) {
        RadioForegroundService.overlays?.hideInviteOverlay()
        call.resolve()
    }

    @PluginMethod
    fun postInviteNotification(call: PluginCall) {
        call.getObject("payload")?.toString()?.let {
            RadioNotificationBuilder.postInviteNotification(context, it)
        }
        call.resolve()
    }

    @PluginMethod
    fun setOverlayScale(call: PluginCall) {
        val raw = call.getDouble("scale", OverlayBounds.DEFAULT_HUD_SCALE.toDouble())
            ?: OverlayBounds.DEFAULT_HUD_SCALE.toDouble()
        val scale = OverlayBounds.clampHudScale(raw.toFloat())
        OverlayPrefs.saveHudScale(context, scale)
        RadioForegroundService.overlays?.setHudScale(scale)
        call.resolve()
    }

    @PluginMethod
    fun checkPlayUpdate(call: PluginCall) {
        val status = PlayUpdateManager.checkForUpdate(context)
        call.resolve(JSObject(status.toJson().toString()))
    }

    @PluginMethod
    fun startPlayUpdate(call: PluginCall) {
        val immediate = call.getBoolean("immediate", false) ?: false
        val result = PlayUpdateManager.startUpdate(activity, immediate)
        call.resolve(JSObject(result.toString()))
    }

    @PluginMethod
    fun openPlayStoreListing(call: PluginCall) {
        val opened = PlayUpdateManager.openPlayStoreListing(context)
        call.resolve(JSObject().put("opened", opened))
    }

    @PluginMethod
    fun playNotificationEffect(call: PluginCall) {
        val assetPath = call.getString("assetPath").orEmpty()
        val volume = (call.getDouble("volume", 1.0) ?: 1.0).toFloat()
        if (assetPath.isNotBlank()) {
            AndroidNotificationAudioPlayer.playAssetEffect(context, assetPath, volume)
        }
        call.resolve()
    }

    @PluginMethod
    fun playNotificationTrack(call: PluginCall) {
        val trackId = call.getString("trackId").orEmpty()
        val url = call.getString("url").orEmpty()
        val volume = (call.getDouble("volume", 1.0) ?: 1.0).toFloat()
        val muted = call.getBoolean("muted", false) ?: false
        val startMs = call.getInt("startMs", 0) ?: 0
        val clipId = call.getString("clipId")
        if (trackId.isNotBlank() && url.isNotBlank()) {
            AndroidNotificationAudioPlayer.playTrack(trackId, url, volume, muted, startMs, clipId)
        }
        call.resolve()
    }

    @PluginMethod
    fun updateNotificationTrack(call: PluginCall) {
        val trackId = call.getString("trackId").orEmpty()
        val volume = call.getDouble("volume")?.toFloat()
        val muted = call.getBoolean("muted")
        val seekMs = call.getInt("seekMs")
        val playbackRate = call.getDouble("playbackRate")?.toFloat()
        if (trackId.isNotBlank()) {
            AndroidNotificationAudioPlayer.updateTrack(trackId, volume, muted, seekMs, playbackRate)
        }
        call.resolve()
    }

    @PluginMethod
    fun stopNotificationTrack(call: PluginCall) {
        val trackId = call.getString("trackId").orEmpty()
        if (trackId.isNotBlank()) {
            AndroidNotificationAudioPlayer.stopTrack(trackId)
        }
        call.resolve()
    }

    @PluginMethod
    fun stopAllNotificationTracks(call: PluginCall) {
        AndroidNotificationAudioPlayer.stopAll()
        call.resolve()
    }

    private fun ensureOverlayManager(): OverlayWindowManager {
        if (!RadioForegroundService.isRunning) {
            RadioForegroundService.startOrUpdate(
                context,
                RadioServiceState(
                    active = true,
                    roomName = "Media Share",
                    presence = "online",
                    overlayEnabled = true,
                    mode = RadioMode.HUD,
                ),
            )
        }
        return RadioForegroundService.getOrCreateOverlays(context)
    }

    companion object {
        @Volatile
        private var activeInstance: RadioBridgePlugin? = null

        @Volatile
        private var pendingShareJson: JSONObject? = null

        @Volatile
        private var pendingPreviewJson: String? = null

        fun emitRadioAction(type: String) {
            emitRawEvent("radio:action", JSONObject().put("type", type).toString())
        }

        fun emitOverlayVoteSkip(queueEntryId: String) {
            val payload = JSONObject()
                .put("type", "overlay_vote_skip")
                .put("queueEntryId", queueEntryId)
                .toString()
            emitRawEvent("radio:action", payload)
        }

        fun emitShareIntent(shareJson: JSONObject) {
            val wv = activeInstance?.bridge?.webView
            if (wv != null) {
                OverlayWebViewFactory.dispatchEvent(wv, "share:incoming", shareJson.toString())
            } else {
                pendingShareJson = shareJson
            }
        }

        fun emitPreviewIntent(payloadJson: String) {
            val wv = activeInstance?.bridge?.webView
            if (wv != null) {
                OverlayWebViewFactory.dispatchEvent(wv, "preview:open", payloadJson)
            } else {
                pendingPreviewJson = payloadJson
            }
        }

        fun emitRawEvent(channel: String, payloadJson: String) {
            val wv = if (MainActivity.isActivityAlive) {
                activeInstance?.bridge?.webView ?: RadioForegroundService.activeHeadlessWebView()
            } else {
                RadioForegroundService.activeHeadlessWebView()
            } ?: return
            OverlayWebViewFactory.dispatchEvent(wv, channel, payloadJson)
        }
    }
}
