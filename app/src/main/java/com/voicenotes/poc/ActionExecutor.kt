package com.voicenotes.poc

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.provider.CalendarContract
import org.json.JSONObject
import java.time.OffsetDateTime
import java.util.TimeZone

object ActionExecutor {

    /** Executes a note's action. Returns a toast-ready description. */
    fun execute(context: Context, note: JSONObject): Result<String> = runCatching {
        val action = note.getJSONObject("action")
        val title = action.optString("title").ifBlank { note.optString("title") }
        val startMs = OffsetDateTime.parse(action.getString("start")).toInstant().toEpochMilli()
        when (action.getString("type")) {
            "create_event" -> {
                val endMs = action.optString("end").takeIf { it.isNotBlank() && it != "null" }
                    ?.let { OffsetDateTime.parse(it).toInstant().toEpochMilli() }
                    ?: (startMs + 3_600_000)
                insertEvent(context, title, startMs, endMs)
                "📅 Event: $title"
            }
            "set_reminder" -> {
                scheduleReminder(context, note.getString("id"), title, startMs)
                "⏰ Reminder: $title"
            }
            else -> throw IllegalArgumentException("Unknown action type")
        }
    }

    private fun insertEvent(context: Context, title: String, startMs: Long, endMs: Long) {
        val calId = primaryCalendarId(context) ?: error("No writable calendar found")
        val eventUri = context.contentResolver.insert(
            CalendarContract.Events.CONTENT_URI,
            ContentValues().apply {
                put(CalendarContract.Events.CALENDAR_ID, calId)
                put(CalendarContract.Events.TITLE, title)
                put(CalendarContract.Events.DTSTART, startMs)
                put(CalendarContract.Events.DTEND, endMs)
                put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
                put(CalendarContract.Events.HAS_ALARM, 1)
            }
        ) ?: error("Calendar insert failed")
        context.contentResolver.insert(
            CalendarContract.Reminders.CONTENT_URI,
            ContentValues().apply {
                put(CalendarContract.Reminders.EVENT_ID, eventUri.lastPathSegment!!.toLong())
                put(CalendarContract.Reminders.MINUTES, 15)
                put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
            }
        )
    }

    private fun primaryCalendarId(context: Context): Long? {
        context.contentResolver.query(
            CalendarContract.Calendars.CONTENT_URI,
            arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.IS_PRIMARY),
            "${CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL} >= ${CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR}",
            null, null
        )?.use { c ->
            var first: Long? = null
            while (c.moveToNext()) {
                if (first == null) first = c.getLong(0)
                if (c.getInt(1) == 1) return c.getLong(0)
            }
            return first
        }
        return null
    }

    @SuppressLint("ScheduleExactAlarm")
    fun scheduleReminder(context: Context, noteId: String, title: String, atMs: Long) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val pi = reminderIntent(context, noteId, title)
        if (android.os.Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) {
            am.set(AlarmManager.RTC_WAKEUP, atMs, pi) // inexact fallback per spec
        } else {
            am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi)
        }
        ReminderStore.add(context, noteId, title, atMs)
    }

    private fun reminderIntent(context: Context, noteId: String, title: String): PendingIntent =
        PendingIntent.getBroadcast(
            context, noteId.hashCode(),
            Intent(context, ReminderReceiver::class.java)
                .putExtra("noteId", noteId).putExtra("title", title),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
}

/** Local cache of scheduled reminders so they survive reboots without network. */
object ReminderStore {
    private const val PREFS = "reminders"

    fun add(context: Context, noteId: String, title: String, atMs: Long) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs.edit().putString(noteId, JSONObject()
            .put("title", title).put("at", atMs).toString()).apply()
    }

    fun remove(context: Context, noteId: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(noteId).apply()
    }

    fun rescheduleAll(context: Context) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        for ((noteId, raw) in prefs.all) {
            val o = JSONObject(raw as String)
            val at = o.getLong("at")
            if (at > now) ActionExecutor.scheduleReminder(context, noteId, o.getString("title"), at)
            else prefs.edit().remove(noteId).apply()
        }
    }
}
