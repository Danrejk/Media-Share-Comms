package com.fra.mediasharecomms

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import androidx.core.app.NotificationCompat

object RadioNotificationBuilder {
    const val CHANNEL_FOREGROUND = "radio_foreground"
    private const val LEGACY_CHANNEL_EVENTS = "radio_events"
    const val CHANNEL_EVENTS = "radio_events_silent_v2"
    const val CHANNEL_EVENTS_SILENT_HUD = "radio_events_hud_silent_v1"
    const val FOREGROUND_NOTIFICATION_ID = 4101
    const val EXTRA_PREVIEW_PAYLOAD = "com.fra.mediasharecomms.EXTRA_PREVIEW_PAYLOAD"

    const val ACTION_TOGGLE_OVERLAY = "com.fra.mediasharecomms.ACTION_TOGGLE_OVERLAY"
    const val ACTION_TOGGLE_DND = "com.fra.mediasharecomms.ACTION_TOGGLE_DND"
    const val ACTION_TOGGLE_RADIO_MUTE = "com.fra.mediasharecomms.ACTION_TOGGLE_RADIO_MUTE"
    const val ACTION_POWER_OFF = "com.fra.mediasharecomms.ACTION_POWER_OFF"
    const val ACTION_INVITE_ACCEPT = "com.fra.mediasharecomms.ACTION_INVITE_ACCEPT"
    const val ACTION_INVITE_DECLINE = "com.fra.mediasharecomms.ACTION_INVITE_DECLINE"
    const val EXTRA_INVITE_PAYLOAD = "com.fra.mediasharecomms.EXTRA_INVITE_PAYLOAD"
    const val EXTRA_INVITE_NOTIFICATION_ID = "com.fra.mediasharecomms.EXTRA_INVITE_NOTIFICATION_ID"

    @Volatile
    private var channelsEnsured = false

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || channelsEnsured) return
        synchronized(this) {
            if (channelsEnsured) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            nm.deleteNotificationChannel(LEGACY_CHANNEL_EVENTS)

            val fgChannel = NotificationChannel(
                CHANNEL_FOREGROUND,
                "Radio aktywne (Zello)",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Stałe powiadomienie utrzymujące łączność głosową i nakładki w tle."
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            }

            val eventsChannel = NotificationChannel(
                CHANNEL_EVENTS,
                "Wiadomości i media (ciche)",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "Ciche powiadomienia o czacie, zdjęciach i klipach bez domyślnego dźwięku telefonu."
                setShowBadge(true)
                enableVibration(false)
                setSound(null, null)
            }

            val eventsHudChannel = NotificationChannel(
                CHANNEL_EVENTS_SILENT_HUD,
                "Historia powiadomień HUD (ciche)",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Ciche powiadomienia w panelu gdy tryb HUD jest aktywny (nie zasłaniają ekranu)."
                setShowBadge(true)
                enableVibration(false)
                setSound(null, null)
            }

            nm.createNotificationChannel(fgChannel)
            nm.createNotificationChannel(eventsChannel)
            nm.createNotificationChannel(eventsHudChannel)
            channelsEnsured = true
        }
    }

    fun buildForegroundNotification(
        context: Context,
        state: RadioServiceState,
    ): Notification {
        ensureChannels(context)

        val openAppIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPi = PendingIntent.getActivity(
            context,
            0,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val baseStatusText = when (state.mode) {
            RadioMode.HUD -> "HUD AKTYWNY · nakładki nad apkami"
            RadioMode.BACKGROUND -> "TŁO (ZELLO) · powiadomienia + audio PTT"
            RadioMode.DND -> "DND · cisza na kanale"
            RadioMode.OFF -> "Radio wyłączone"
        }
        val statusText = if (state.radioActive) {
            val radioLabel = state.radioSummary?.takeIf { it.isNotBlank() } ?: "Radio FM"
            val muteSuffix = if (state.radioMuted) " (wyciszone)" else ""
            "FM: $radioLabel$muteSuffix · $baseStatusText"
        } else {
            baseStatusText
        }

        val hudLabel = if (state.overlayEnabled && state.mode != RadioMode.DND) {
            "HUD OFF"
        } else {
            "HUD ON"
        }
        val dndLabel = if (state.presence == "afk") "DND OFF" else "DND"

        val builder = NotificationCompat.Builder(context, CHANNEL_FOREGROUND)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Media Share Comms · #${state.roomName}")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentPi)
            .addAction(0, hudLabel, actionPendingIntent(context, 1, ACTION_TOGGLE_OVERLAY))
        if (state.radioActive) {
            val muteLabel = if (state.radioMuted) "Odcisz FM" else "Wycisz FM"
            builder.addAction(0, muteLabel, actionPendingIntent(context, 4, ACTION_TOGGLE_RADIO_MUTE))
        } else {
            builder.addAction(0, dndLabel, actionPendingIntent(context, 2, ACTION_TOGGLE_DND))
        }
        return builder
            .addAction(0, "Wyłącz", actionPendingIntent(context, 3, ACTION_POWER_OFF))
            .build()
    }

    fun postEventNotification(
        context: Context,
        id: String,
        title: String,
        body: String,
        silent: Boolean = true,
        mediaUrl: String? = null,
        mediaType: String? = null,
        previewPayloadJson: String? = null,
    ) {
        val isHudActive = RadioForegroundService.currentState.mode == RadioMode.HUD &&
            DeviceHelpers.isScreenUnlockedAndInteractive(context)

        ensureChannels(context)
        val isLowRam = DeviceHelpers.isLowRamDevice(context)
        val wantsThumb = !mediaUrl.isNullOrBlank() &&
            (mediaType == "image" || mediaType == "gif" || (mediaType == "video" && !isLowRam))
        if (wantsThumb) {
            val appCtx = context.applicationContext
            Thread {
                val thumb = NotificationThumbnailLoader.loadThumbnail(
                    mediaUrl = mediaUrl!!,
                    mediaType = mediaType!!,
                    skipRemoteVideoFrame = DeviceHelpers.isLowRamDevice(appCtx),
                )
                notifyNow(appCtx, id, title, body, silent, isHudActive, previewPayloadJson, thumb)
            }.apply {
                isDaemon = true
                start()
            }
            return
        }
        notifyNow(context, id, title, body, silent, isHudActive, previewPayloadJson, null)
    }

    private fun notifyNow(
        context: Context,
        id: String,
        title: String,
        body: String,
        @Suppress("UNUSED_PARAMETER") silent: Boolean,
        isHudActive: Boolean,
        previewPayloadJson: String?,
        thumbnail: Bitmap?,
    ) {
        val openAppIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!previewPayloadJson.isNullOrBlank()) {
                action = "com.fra.mediasharecomms.OPEN_PREVIEW_${id.hashCode()}"
                putExtra(EXTRA_PREVIEW_PAYLOAD, previewPayloadJson)
            }
        }
        val contentPi = PendingIntent.getActivity(
            context,
            id.hashCode(),
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val channelId = if (isHudActive) CHANNEL_EVENTS_SILENT_HUD else CHANNEL_EVENTS
        val priority = if (isHudActive) NotificationCompat.PRIORITY_LOW else NotificationCompat.PRIORITY_HIGH
        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setSilent(true)
            .setDefaults(0)
            .setPriority(priority)
            .setContentIntent(contentPi)

        if (thumbnail != null) {
            builder
                .setLargeIcon(thumbnail)
                .setStyle(
                    NotificationCompat.BigPictureStyle()
                        .bigPicture(thumbnail)
                        .bigLargeIcon(null as Bitmap?)
                        .setSummaryText(body),
                )
        } else {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(id.hashCode(), builder.build())
    }

    fun postInviteNotification(
        context: Context,
        inviteJson: String,
    ) {
        val obj = runCatching { org.json.JSONObject(inviteJson) }.getOrNull() ?: return
        ensureChannels(context)
        val inviteId = obj.optString("inviteId", System.currentTimeMillis().toString())
        val ttlMs = obj.optLong("ttlMs", 60_000L).coerceIn(10_000L, 120_000L)
        val fromObj = obj.optJSONObject("from")
        val targetRoom = obj.optJSONObject("targetRoom")
        val fromName = fromObj?.optString("username")?.ifBlank { "Ktoś" } ?: "Ktoś"
        val roomName = targetRoom?.optString("name")?.ifBlank { "kanał" } ?: "kanał"
        val isRadio = targetRoom?.optString("kind") == "radio"
        val stationName = targetRoom?.optJSONObject("radioStation")?.optString("name")?.ifBlank { null }
        val nowPlaying = obj.optString("radioNowPlaying").ifBlank { null }
        val notificationId = ("invite:$inviteId").hashCode()

        val title = "Zaproszenie od $fromName"
        val body = buildString {
            append("Dołącz na #$roomName")
            if (isRadio && stationName != null) {
                append(" · FM: $stationName")
            }
            if (isRadio && nowPlaying != null) {
                append(" ($nowPlaying)")
            }
        }

        val openAppIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPi = PendingIntent.getActivity(
            context,
            notificationId,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val acceptPi = inviteActionPendingIntent(
            context = context,
            requestCode = notificationId + 1,
            action = ACTION_INVITE_ACCEPT,
            inviteJson = inviteJson,
            notificationId = notificationId,
        )
        val declinePi = inviteActionPendingIntent(
            context = context,
            requestCode = notificationId + 2,
            action = ACTION_INVITE_DECLINE,
            inviteJson = inviteJson,
            notificationId = notificationId,
        )

        val notification = NotificationCompat.Builder(context, CHANNEL_EVENTS)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setTimeoutAfter(ttlMs)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setContentIntent(contentPi)
            .addAction(0, "Dołącz", acceptPi)
            .addAction(0, "Odrzuć", declinePi)
            .build()

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(notificationId, notification)
    }

    private fun inviteActionPendingIntent(
        context: Context,
        requestCode: Int,
        action: String,
        inviteJson: String,
        notificationId: Int,
    ): PendingIntent {
        val intent = Intent(context, RadioNotificationActionReceiver::class.java).apply {
            this.action = action
            putExtra(EXTRA_INVITE_PAYLOAD, inviteJson)
            putExtra(EXTRA_INVITE_NOTIFICATION_ID, notificationId)
        }
        return PendingIntent.getBroadcast(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun actionPendingIntent(
        context: Context,
        requestCode: Int,
        action: String,
    ): PendingIntent {
        val intent = Intent(context, RadioNotificationActionReceiver::class.java).apply {
            this.action = action
        }
        return PendingIntent.getBroadcast(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
