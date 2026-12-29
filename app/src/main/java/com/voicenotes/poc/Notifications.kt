package com.voicenotes.poc

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import org.json.JSONObject

/** Notification channels and the notifications VoxMaster posts. */
object Notifications {
    const val CH_ACTIONS = "voxmaster_actions"
    const val CH_REMINDERS = "voxmaster_alarm"
    const val CH_PROCESSING = "voxmaster_processing"
    /** The first reminder channel: Android never lets an app change a channel's sound, so it is replaced. */
    private const val CH_REMINDERS_OLD = "voxmaster_reminders"

    const val EXTRA_NOTE_ID = "noteId"
    const val PROCESSING_ID = 1

    private val ACTION_BUZZ = longArrayOf(0, 150, 100, 150)
    private val ALARM_BUZZ = longArrayOf(0, 800, 400, 800, 400, 800)

    fun ensureChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.deleteNotificationChannel(CH_REMINDERS_OLD)
        nm.createNotificationChannel(
            NotificationChannel(CH_ACTIONS, "Actions to confirm", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "A processed note proposes an action waiting for EXECUTE"
                enableVibration(true)
                vibrationPattern = ACTION_BUZZ
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_REMINDERS, "Reminders", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Reminders set from a note, with the alarm sound"
                setSound(
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                )
                enableVibration(true)
                vibrationPattern = ALARM_BUZZ
            }
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_PROCESSING, "Processing notes", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while a note is being sent and analyzed"
            }
        )
    }

    /** Opens the app on that note's editor. One request code per note so extras never mix. */
    fun openNote(context: Context, noteId: String): PendingIntent =
        PendingIntent.getActivity(
            context, noteId.hashCode(),
            Intent(context, MainActivity::class.java)
                .putExtra(EXTRA_NOTE_ID, noteId)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

    private fun openApp(context: Context): PendingIntent =
        PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

    fun processing(context: Context): Notification =
        NotificationCompat.Builder(context, CH_PROCESSING)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("VoxMaster")
            .setContentText("Processing note…")
            .setContentIntent(openApp(context))
            .setOngoing(true)
            .build()

    fun notifyAction(context: Context, note: JSONObject) {
        val id = note.optString("id")
        val text = actionSummary(note.optJSONObject("action") ?: return)
        post(context, id.hashCode(),
            NotificationCompat.Builder(context, CH_ACTIONS)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("⚡ Action to confirm · № ${note.optString("num")}")
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(openNote(context, id))
                .setAutoCancel(true)
                .build())
    }

    fun notifyFailure(context: Context, message: String) {
        post(context, "failure".hashCode(),
            NotificationCompat.Builder(context, CH_ACTIONS)
                .setSmallIcon(android.R.drawable.stat_notify_error)
                .setContentTitle("❌ Note not processed")
                .setContentText(message)
                .setContentIntent(openApp(context))
                .setAutoCancel(true)
                .build())
    }

    fun notifyReminder(context: Context, noteId: String, title: String) {
        post(context, noteId.hashCode(),
            NotificationCompat.Builder(context, CH_REMINDERS)
                .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setContentTitle("⏰ VoxMaster")
                .setContentText(title)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setContentIntent(openNote(context, noteId))
                .setAutoCancel(true)
                .build())
    }

    /** The short double buzz of an action notification, for when the app is already on screen. */
    fun buzz(context: Context) {
        val vibrator = if (Build.VERSION.SDK_INT >= 31) {
            context.getSystemService(VibratorManager::class.java).defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Vibrator::class.java)
        }
        vibrator?.vibrate(VibrationEffect.createWaveform(ACTION_BUZZ, -1))
    }

    fun hasProposedAction(note: JSONObject): Boolean =
        note.optString("actionStatus") == "proposed" && note.optJSONObject("action") != null

    private fun actionSummary(a: JSONObject): String = when (a.optString("type")) {
        "launch_agent" -> "🤖 ${a.optString("project")} · ${a.optString("task")}"
        "create_event" -> "📅 ${a.optString("title")} · ${a.optString("start").take(16).replace('T', ' ')}"
        "set_reminder" -> "⏰ ${a.optString("title")} · ${a.optString("start").take(16).replace('T', ' ')}"
        else -> "✅ ${a.optString("title")}"
    }

    private fun post(context: Context, id: Int, notification: Notification) {
        ensureChannels(context)
        try {
            context.getSystemService(NotificationManager::class.java).notify(id, notification)
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS refused: nothing to show.
        }
    }
}
