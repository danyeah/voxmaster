package com.voicenotes.poc

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val noteId = intent.getStringExtra("noteId") ?: return
        Notifications.notifyReminder(context, noteId, intent.getStringExtra("title") ?: "Reminder")
        ReminderStore.remove(context, noteId)
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) ReminderStore.rescheduleAll(context)
    }
}
