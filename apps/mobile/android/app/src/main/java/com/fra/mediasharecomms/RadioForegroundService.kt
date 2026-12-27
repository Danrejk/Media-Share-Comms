package com.fra.mediasharecomms

import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import org.json.JSONObject

class RadioForegroundService : Service() {
    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var screenReceiver: BroadcastReceiver? = null
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var lastNetworkHandle: Long? = null
    @Volatile private var lastTransportMask: Int = 0
    @Volatile private var lastValidated: Boolean = false

    private val heartbeatHandler = Handler(Looper.getMainLooper())
    private val heartbeatRunnable: Runnable = object : Runnable {
        override fun run() {
            if (!isRunning) return
            MainActivity.ensureWebViewTimersActive()
            headlessHost?.ensureActive()
            heartbeatHandler.postDelayed(this, WEBVIEW_HEARTBEAT_INTERVAL_MS)
        }
    }

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        instance = this
        overlays = getOrCreateOverlays(applicationContext)
        updateLocksForState(currentState)
        registerScreenReceiver()
        registerNetworkCallback()
        startHeartbeat()
        emitScreenState()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }

        val state = RadioServiceState(
            active = true,
            roomName = intent?.getStringExtra(EXTRA_ROOM_NAME) ?: currentState.roomName,
            presence = intent?.getStringExtra(EXTRA_PRESENCE) ?: currentState.presence,
            overlayEnabled = intent?.getBooleanExtra(EXTRA_OVERLAY_ENABLED, currentState.overlayEnabled)
                ?: currentState.overlayEnabled,
            mode = RadioMode.fromWire(intent?.getStringExtra(EXTRA_MODE) ?: currentState.mode.wireName),
            radioActive = intent?.getBooleanExtra(EXTRA_RADIO_ACTIVE, currentState.radioActive)
                ?: currentState.radioActive,
            radioSummary = intent?.getStringExtra(EXTRA_RADIO_SUMMARY) ?: currentState.radioSummary,
            radioMuted = intent?.getBooleanExtra(EXTRA_RADIO_MUTED, currentState.radioMuted)
                ?: currentState.radioMuted,
        )
        currentState = state
        updateLocksForState(state)

        val notification = RadioNotificationBuilder.buildForegroundNotification(this, state)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                RadioNotificationBuilder.FOREGROUND_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING,
            )
        } else {
            startForeground(RadioNotificationBuilder.FOREGROUND_NOTIFICATION_ID, notification)
        }
        lastNotifiedState = state

        if (state.mode != RadioMode.HUD) {
            overlays?.hideMediaOverlay(null)
            overlays?.hideChatOverlay()
            overlays?.hideToastOverlay()
            overlays?.hideSubscribeOverlay()
        }

        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        // Android calls onTaskRemoved BEFORE MainActivity.onDestroy() flips
        // isActivityAlive = false, so force-start the headless WebView host.
        if (isRunning && currentState.mode != RadioMode.OFF) {
            startHeadlessHostIfNeeded(applicationContext, force = true)
        }
    }

    override fun onDestroy() {
        isRunning = false
        currentState = RadioServiceState(active = false, mode = RadioMode.OFF)
        lastNotifiedState = null
        stopHeartbeat()
        unregisterNetworkCallback()
        unregisterScreenReceiver()
        stopHeadlessHost()
        AndroidNotificationAudioPlayer.stopAll()
        overlays?.destroyAll()
        overlays = null
        releaseLocks()
        instance = null
        super.onDestroy()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        // Release idle overlay resources under memory pressure without stopping the
        // foreground service or dropping the active WebSocket connection.
        overlays?.trimMemory(level)
    }

    private fun startHeartbeat() {
        heartbeatHandler.removeCallbacks(heartbeatRunnable)
        heartbeatHandler.postDelayed(heartbeatRunnable, WEBVIEW_HEARTBEAT_INTERVAL_MS)
    }

    private fun stopHeartbeat() {
        heartbeatHandler.removeCallbacks(heartbeatRunnable)
    }

    private fun registerNetworkCallback() {
        val cm = applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return
        connectivityManager = cm
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                lastNetworkHandle = network.networkHandle
                emitNetworkAvailable()
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                val handle = network.networkHandle
                val mask = computeTransportMask(networkCapabilities)
                val validated = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                val shouldEmit = shouldEmitNetworkAvailable(
                    previousHandle = lastNetworkHandle,
                    previousTransportMask = lastTransportMask,
                    previousValidated = lastValidated,
                    currentHandle = handle,
                    currentTransportMask = mask,
                    currentValidated = validated,
                )
                lastNetworkHandle = handle
                lastTransportMask = mask
                lastValidated = validated
                if (shouldEmit) {
                    emitNetworkAvailable()
                }
            }

            override fun onLost(network: Network) {
                if (network.networkHandle == lastNetworkHandle) {
                    lastNetworkHandle = null
                    lastTransportMask = 0
                    lastValidated = false
                }
            }
        }
        networkCallback = callback
        runCatching {
            cm.registerDefaultNetworkCallback(callback)
        }.onFailure {
            networkCallback = null
        }
    }

    private fun unregisterNetworkCallback() {
        val cm = connectivityManager
        val callback = networkCallback
        networkCallback = null
        connectivityManager = null
        lastNetworkHandle = null
        lastTransportMask = 0
        lastValidated = false
        if (cm != null && callback != null) {
            runCatching { cm.unregisterNetworkCallback(callback) }
        }
    }

    private fun emitNetworkAvailable() {
        RadioBridgePlugin.emitRawEvent("radio:action", EVENT_NETWORK_AVAILABLE_JSON)
    }

    private fun registerScreenReceiver() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action == Intent.ACTION_SCREEN_OFF) {
                    NotificationThumbnailLoader.clearCache()
                    overlays?.trimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
                }
                emitScreenState()
            }
        }
        screenReceiver = receiver
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(receiver, filter)
            }
        }
    }

    private fun unregisterScreenReceiver() {
        val receiver = screenReceiver ?: return
        screenReceiver = null
        runCatching { unregisterReceiver(receiver) }
    }

    private fun emitScreenState() {
        val interactive = DeviceHelpers.isScreenUnlockedAndInteractive(applicationContext)
        val payload = JSONObject()
            .put("type", "screen_state_changed")
            .put("interactive", interactive)
            .toString()
        RadioBridgePlugin.emitRawEvent("radio:action", payload)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun updateLocksForState(state: RadioServiceState) {
        if (state.active && state.mode != RadioMode.OFF) {
            acquireLocks()
        } else {
            releaseLocks()
        }
    }

    private fun acquireLocks() {
        if (wifiLock?.isHeld != true) {
            runCatching {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wifiManager.createWifiLock(mode, "msc:radio-wifi-lock").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        }
        if (wakeLock?.isHeld != true) {
            runCatching {
                val powerManager = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        }
        // Intentionally avoid holding a permanent USAGE_VOICE_COMMUNICATION AudioFocus lock
        // while idle — on Snapdragon/Android devices it blocks WebView getUserMedia() capture.
    }

    private fun releaseLocks() {
        runCatching {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        }
        wifiLock = null
        runCatching {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        }
        wakeLock = null
    }

    companion object {
        const val ACTION_UPDATE = "com.fra.mediasharecomms.SERVICE_UPDATE"
        const val ACTION_STOP = "com.fra.mediasharecomms.SERVICE_STOP"
        const val EXTRA_ROOM_NAME = "roomName"
        const val EXTRA_PRESENCE = "presence"
        const val EXTRA_OVERLAY_ENABLED = "overlayEnabled"
        const val EXTRA_MODE = "mode"
        const val EXTRA_RADIO_ACTIVE = "radioActive"
        const val EXTRA_RADIO_SUMMARY = "radioSummary"
        const val EXTRA_RADIO_MUTED = "radioMuted"
        const val WAKE_LOCK_TAG = "msc:radio-cpu-lock"
        const val WEBVIEW_HEARTBEAT_INTERVAL_MS = 20_000L
        const val EVENT_NETWORK_AVAILABLE_JSON = """{"type":"network_available"}"""

        internal fun computeTransportMask(caps: NetworkCapabilities): Int {
            var mask = 0
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) mask = mask or 1
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) mask = mask or 2
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) mask = mask or 4
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) mask = mask or 8
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_BLUETOOTH)) mask = mask or 16
            return mask
        }

        internal fun shouldEmitNetworkAvailable(
            previousHandle: Long?,
            previousTransportMask: Int,
            previousValidated: Boolean,
            currentHandle: Long,
            currentTransportMask: Int,
            currentValidated: Boolean,
        ): Boolean {
            if (previousHandle != currentHandle) return true
            if (previousTransportMask != currentTransportMask) return true
            if (currentValidated && !previousValidated) return true
            return false
        }

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var currentState: RadioServiceState = RadioServiceState()
            private set

        @Volatile
        private var instance: RadioForegroundService? = null

        @Volatile
        var overlays: OverlayWindowManager? = null
            private set

        @Volatile
        private var headlessHost: HeadlessRadioHost? = null

        fun activeHeadlessWebView(): android.webkit.WebView? = headlessHost?.webView

        @Synchronized
        fun startHeadlessHostIfNeeded(context: Context, force: Boolean = false) {
            if (!isRunning || currentState.mode == RadioMode.OFF || (!force && MainActivity.isActivityAlive)) {
                return
            }
            val host = headlessHost ?: HeadlessRadioHost(context.applicationContext).also {
                headlessHost = it
            }
            host.start()
        }

        @Synchronized
        fun stopHeadlessHost() {
            headlessHost?.stop()
            headlessHost = null
        }

        @Volatile
        private var lastNotifiedState: RadioServiceState? = null

        internal fun shouldUpdateForegroundNotification(
            isRunning: Boolean,
            lastNotified: RadioServiceState?,
            next: RadioServiceState,
        ): Boolean = isRunning && lastNotified != next

        @Synchronized
        fun getOrCreateOverlays(context: Context): OverlayWindowManager {
            overlays?.let { return it }
            return OverlayWindowManager(context.applicationContext).also { overlays = it }
        }

        fun startOrUpdate(context: Context, state: RadioServiceState) {
            val prevState = currentState
            currentState = state
            val intent = Intent(context, RadioForegroundService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_ROOM_NAME, state.roomName)
                putExtra(EXTRA_PRESENCE, state.presence)
                putExtra(EXTRA_OVERLAY_ENABLED, state.overlayEnabled)
                putExtra(EXTRA_MODE, state.mode.wireName)
                putExtra(EXTRA_RADIO_ACTIVE, state.radioActive)
                putExtra(EXTRA_RADIO_SUMMARY, state.radioSummary)
                putExtra(EXTRA_RADIO_MUTED, state.radioMuted)
            }
            if (isRunning) {
                if (prevState.active != state.active || prevState.mode != state.mode) {
                    instance?.updateLocksForState(state)
                }
                if (shouldUpdateForegroundNotification(isRunning = true, lastNotified = lastNotifiedState, next = state)) {
                    val notification = RadioNotificationBuilder.buildForegroundNotification(context, state)
                    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.notify(RadioNotificationBuilder.FOREGROUND_NOTIFICATION_ID, notification)
                    lastNotifiedState = state
                }
                if (state.mode != RadioMode.HUD) {
                    overlays?.hideMediaOverlay(null)
                    overlays?.hideChatOverlay()
                    overlays?.hideToastOverlay()
                    overlays?.hideSubscribeOverlay()
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            stopHeadlessHost()
            overlays?.destroyAll()
            context.stopService(Intent(context, RadioForegroundService::class.java))
        }
    }
}
