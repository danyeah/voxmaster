package com.voicenotes.poc

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

/**
 * Sends a recording or a typed note and waits for the analysis, as a foreground service:
 * closing the app no longer drops the request (and the note with it).
 */
class UploadService : Service() {

    /** The visible activity; when none is set the result becomes a notification. Main thread only. */
    interface Listener {
        fun onUploadDone(kind: String, result: Result<JSONObject>)
    }

    companion object {
        const val KIND_AUDIO = "audio"
        const val KIND_TEXT = "text"
        private const val EXTRA_KIND = "kind"
        private const val EXTRA_PCM = "pcm"
        private const val EXTRA_DURATION = "duration"
        private const val EXTRA_TEXT = "text"

        /** Uploads still running. Main thread only. */
        var pending = 0
            private set
        var listener: Listener? = null

        fun sendAudio(context: Context, pcm: File, durationSec: Long) = start(context,
            Intent(context, UploadService::class.java)
                .putExtra(EXTRA_KIND, KIND_AUDIO)
                .putExtra(EXTRA_PCM, pcm.absolutePath)
                .putExtra(EXTRA_DURATION, durationSec))

        fun sendText(context: Context, text: String) = start(context,
            Intent(context, UploadService::class.java)
                .putExtra(EXTRA_KIND, KIND_TEXT)
                .putExtra(EXTRA_TEXT, text))

        private fun start(context: Context, intent: Intent) {
            pending++
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (e: RuntimeException) {
                pending--
                throw e
            }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Notifications.ensureChannels(this)
        ServiceCompat.startForeground(
            this, Notifications.PROCESSING_ID, Notifications.processing(this),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        )
        val kind = intent?.getStringExtra(EXTRA_KIND)
        if (intent == null || kind == null) {
            stopIfIdle()
            return START_NOT_STICKY
        }
        scope.launch {
            val result = withContext(Dispatchers.IO) { upload(kind, intent) }
            pending--
            deliver(kind, result)
            stopIfIdle()
        }
        return START_NOT_STICKY
    }

    private fun upload(kind: String, intent: Intent): Result<JSONObject> {
        val engine = RemoteEngine()
        if (kind == KIND_TEXT) return engine.uploadText(intent.getStringExtra(EXTRA_TEXT).orEmpty())
        val pcm = File(intent.getStringExtra(EXTRA_PCM) ?: return Result.failure(IllegalStateException("no recording")))
        return runCatching { AudioRecorder(this).pcmToWav(pcm) }.mapCatching { wav ->
            try {
                engine.uploadNote(wav, intent.getLongExtra(EXTRA_DURATION, 0), android.os.Build.MODEL).getOrThrow()
            } finally {
                wav.delete()
            }
        }
    }

    private fun deliver(kind: String, result: Result<JSONObject>) {
        val visible = listener
        if (visible != null) return visible.onUploadDone(kind, result)
        result.fold(
            onSuccess = { note -> if (Notifications.hasProposedAction(note)) Notifications.notifyAction(this, note) },
            onFailure = { Notifications.notifyFailure(this, it.message ?: it.toString()) }
        )
    }

    private fun stopIfIdle() {
        if (pending > 0) return
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}
