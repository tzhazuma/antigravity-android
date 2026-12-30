package com.azuma.antigravity

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class KeepAliveService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private val workerExecutor = Executors.newSingleThreadExecutor()

    override fun onCreate() {
        super.onCreate()
        ensureChannels(this)
        acquireWakeLock()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels(this)

        when (intent?.action) {
            ACTION_STOP_SERVICE -> {
                workerExecutor.execute {
                    TermuxLauncher.stopEngine(applicationContext)
                }
                sendBroadcast(
                    Intent(AppConfig.ACTION_ENGINE_STOPPED).setPackage(packageName)
                )
                stopForegroundCompat()
                stopSelf()
                return START_NOT_STICKY
            }

            ACTION_RESTART_ENGINE -> {
                promoteToForeground("Restarting Antigravity engine…")
                workerExecutor.execute {
                    TermuxLauncher.restartEngine(applicationContext)
                    sendBroadcast(
                        Intent(AppConfig.ACTION_ENGINE_RESTART_REQUESTED).setPackage(packageName)
                    )
                }
                return START_STICKY
            }

            ACTION_UPDATE_STATUS -> {
                val statusText = intent.getStringExtra(EXTRA_STATUS_TEXT)
                    ?: getString(R.string.notif_engine_body)
                promoteToForeground(statusText)
                return START_STICKY
            }

            else -> {
                promoteToForeground(getString(R.string.notif_engine_body))
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        isRunning = false
        releaseWakeLock()
        workerExecutor.shutdown()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun promoteToForeground(bodyText: String) {
        val notification = buildEngineNotification(bodyText)
        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID_ENGINE, notification, serviceType)
        isRunning = true
    }

    private fun stopForegroundCompat() {
        isRunning = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }

    private fun buildEngineNotification(bodyText: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val openPending = PendingIntent.getActivity(
            this,
            100,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val restartIntent = Intent(this, KeepAliveService::class.java).apply {
            action = ACTION_RESTART_ENGINE
        }
        val restartPending = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PendingIntent.getForegroundService(
                this,
                101,
                restartIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        } else {
            PendingIntent.getService(
                this,
                101,
                restartIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        val stopIntent = Intent(this, KeepAliveService::class.java).apply {
            action = ACTION_STOP_SERVICE
        }
        val stopPending = PendingIntent.getService(
            this,
            102,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ENGINE)
            .setSmallIcon(R.drawable.ic_antigravity_logo)
            .setContentTitle(getString(R.string.notif_engine_title))
            .setContentText(bodyText)
            .setContentIntent(openPending)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .addAction(0, getString(R.string.notif_action_open), openPending)
            .addAction(0, getString(R.string.notif_action_restart), restartPending)
            .addAction(0, getString(R.string.notif_action_stop), stopPending)
            .build()
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        wakeLock = pm.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "Antigravity:EngineKeepAlive"
        ).apply {
            setReferenceCounted(false)
            acquire(12 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
        } finally {
            wakeLock = null
        }
    }

    companion object {
        private const val TAG = "KeepAliveService"
        const val CHANNEL_ENGINE = "antigravity_engine"
        const val CHANNEL_ALERTS = "antigravity_alerts"
        const val NOTIFICATION_ID_ENGINE = 4410

        const val ACTION_START = "com.azuma.antigravity.service.START"
        const val ACTION_RESTART_ENGINE = "com.azuma.antigravity.service.RESTART_ENGINE"
        const val ACTION_STOP_SERVICE = "com.azuma.antigravity.service.STOP_SERVICE"
        const val ACTION_UPDATE_STATUS = "com.azuma.antigravity.service.UPDATE_STATUS"
        const val EXTRA_STATUS_TEXT = "status_text"

        @Volatile
        var isRunning: Boolean = false
            private set

        private val alertIdGen = AtomicInteger(4411)

        fun start(context: Context, statusText: String? = null): Boolean {
            val intent = Intent(context, KeepAliveService::class.java).apply {
                action = if (statusText != null) ACTION_UPDATE_STATUS else ACTION_START
                if (statusText != null) {
                    putExtra(EXTRA_STATUS_TEXT, statusText)
                }
            }
            return try {
                ContextCompat.startForegroundService(context, intent)
                true
            } catch (e: Exception) {
                Log.w(TAG, "Unable to start KeepAliveService: ${e.javaClass.simpleName}: ${e.message}")
                false
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, KeepAliveService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "Unable to stop KeepAliveService: ${e.message}")
            }
        }

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(NotificationManager::class.java) ?: return

            if (manager.getNotificationChannel(CHANNEL_ENGINE) == null) {
                val engineChannel = NotificationChannel(
                    CHANNEL_ENGINE,
                    context.getString(R.string.notif_channel_engine_name),
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "Keeps the local Antigravity engine companion session alive"
                    setShowBadge(false)
                }
                manager.createNotificationChannel(engineChannel)
            }

            if (manager.getNotificationChannel(CHANNEL_ALERTS) == null) {
                val alertsChannel = NotificationChannel(
                    CHANNEL_ALERTS,
                    context.getString(R.string.notif_channel_alerts_name),
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "Notifications from Antigravity agent turns and tasks"
                }
                manager.createNotificationChannel(alertsChannel)
            }
        }

        fun showAlertNotification(context: Context, title: String, body: String) {
            ensureChannels(context)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) return
            }

            val openIntent = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
            val openPending = PendingIntent.getActivity(
                context,
                200,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_antigravity_logo)
                .setContentTitle(title.ifBlank { context.getString(R.string.app_name) })
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(openPending)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build()

            try {
                NotificationManagerCompat.from(context)
                    .notify(alertIdGen.getAndIncrement(), notification)
            } catch (_: SecurityException) {
            }
        }
    }
}
