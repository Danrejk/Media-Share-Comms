package com.fra.mediasharecomms

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject

class RadioNotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            RadioNotificationBuilder.ACTION_TOGGLE_OVERLAY -> {
                RadioBridgePlugin.emitRadioAction("toggle_overlay")
            }
            RadioNotificationBuilder.ACTION_TOGGLE_DND -> {
                RadioBridgePlugin.emitRadioAction("toggle_dnd")
            }
            RadioNotificationBuilder.ACTION_TOGGLE_RADIO_MUTE -> {
                RadioBridgePlugin.emitRadioAction("toggle_radio_mute")
            }
            RadioNotificationBuilder.ACTION_POWER_OFF -> {
                RadioBridgePlugin.emitRadioAction("power_off")
                RadioForegroundService.stop(context)
            }
            RadioNotificationBuilder.ACTION_INVITE_ACCEPT,
            RadioNotificationBuilder.ACTION_INVITE_DECLINE -> {
                val inviteJson = intent.getStringExtra(RadioNotificationBuilder.EXTRA_INVITE_PAYLOAD)
                    ?: return
                val notificationId = intent.getIntExtra(
                    RadioNotificationBuilder.EXTRA_INVITE_NOTIFICATION_ID,
                    0,
                )
                if (notificationId != 0) {
                    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.cancel(notificationId)
                }
                val action = if (intent.action == RadioNotificationBuilder.ACTION_INVITE_ACCEPT) {
                    "join"
                } else {
                    "decline"
                }
                val inviteObj = runCatching { JSONObject(inviteJson) }.getOrNull() ?: return
                val eventJson = JSONObject()
                    .put("type", "invite_action")
                    .put("action", action)
                    .put("invite", inviteObj)
                    .toString()
                RadioBridgePlugin.emitRawEvent("radio:action", eventJson)
                if (action == "join") {
                    val openIntent = Intent(context, MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                            Intent.FLAG_ACTIVITY_SINGLE_TOP or
                            Intent.FLAG_ACTIVITY_CLEAR_TOP
                    }
                    runCatching { context.startActivity(openIntent) }
                }
            }
        }
    }
}
