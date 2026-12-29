package com.voicenotes.poc

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.voicenotes.poc.databinding.ActivityMainBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.IOException

class MainActivity : AppCompatActivity(), UploadService.Listener {

    private lateinit var binding: ActivityMainBinding
    private lateinit var recorder: AudioRecorder
    private lateinit var engine: RemoteEngine

    private var serverReady = false
    private var autoTranscribe = true
    private var isRecording = false
    private var currentPcmFile: File? = null
    private var recordStartMs = 0L
    private var levelJob: Job? = null
    /** A note to open once the list is loaded (tap on an action or reminder notification). */
    private var openOnLoad: String? = null
    private val notesCache = mutableMapOf<String, org.json.JSONObject>()

    private val requestPermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants[Manifest.permission.RECORD_AUDIO] != true) toast("⛔ Mic permission denied")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        recorder = AudioRecorder(this)
        engine = RemoteEngine()

        Notifications.ensureChannels(this)
        openOnLoad = noteToOpen(intent)
        setupWebView()

        val wanted = mutableListOf(
            Manifest.permission.RECORD_AUDIO,
            Manifest.permission.READ_CALENDAR,
            Manifest.permission.WRITE_CALENDAR
        )
        if (android.os.Build.VERSION.SDK_INT >= 33) wanted.add(Manifest.permission.POST_NOTIFICATIONS)
        val missing = wanted.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) requestPermissions.launch(missing.toTypedArray())
        ReminderStore.rescheduleAll(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        noteToOpen(intent)?.let {
            openOnLoad = it
            pushNotes()
        }
    }

    /** From a local notification (extra) or a push deep link `voxmaster://note/<id>`. */
    private fun noteToOpen(intent: Intent): String? {
        intent.getStringExtra(Notifications.EXTRA_NOTE_ID)?.let { return it }
        val uri = intent.data ?: return null
        if (uri.scheme != "voxmaster" || uri.host != "note") return null
        return uri.pathSegments.singleOrNull()?.takeIf { NOTE_ID.matches(it) }
    }

    private var pageLoaded = false

    override fun onStart() {
        super.onStart()
        UploadService.listener = this
        // Notes that finished while the app was in the background.
        if (pageLoaded) pushNotes()
    }

    override fun onStop() {
        UploadService.listener = null
        super.onStop()
    }

    /** The app is on screen: refresh, a short buzz for a proposed action, and the usual toasts. */
    override fun onUploadDone(kind: String, result: Result<JSONObject>) {
        result.fold(
            onSuccess = { note ->
                if (kind == UploadService.KIND_TEXT) js("uiTextSent()")
                pushNotes()
                if (Notifications.hasProposedAction(note)) Notifications.buzz(this)
                toast("✅ ${note.optString("intent")} → @${note.optString("topic")}")
            },
            onFailure = {
                if (UploadService.pending == 0) js("uiProcessing(false)")
                toast("❌ ${apiMessage(it)}")
            }
        )
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        binding.webView.settings.javaScriptEnabled = true
        binding.webView.addJavascriptInterface(NativeBridge(), "VoxNative")
        binding.webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                pageLoaded = true
                pushNotes()
                checkServers()
            }
        }
        binding.webView.loadUrl("file:///android_asset/index.html")
    }

    inner class NativeBridge {
        @JavascriptInterface
        fun toggleRecord() {
            runOnUiThread { if (isRecording) stopAndProcess() else startRecording() }
        }

        @JavascriptInterface
        fun setAutoTranscribe(on: Boolean) {
            autoTranscribe = on
        }

        @JavascriptInterface
        fun updateNote(id: String, json: String) {
            lifecycleScope.launch {
                js("uiBusy(true)")
                val result = withContext(Dispatchers.IO) {
                    runCatching { org.json.JSONObject(json) }.mapCatching { body ->
                        engine.updateNote(id, body).getOrThrow()
                    }
                }
                js("uiBusy(false)")
                result.fold(
                    onSuccess = { pushNotes(); toast("✅ Note updated") },
                    onFailure = { toast("❌ ${it.message}") }
                )
            }
        }

        @JavascriptInterface
        fun deleteNote(id: String) {
            lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) { engine.deleteNote(id) }
                result.fold(
                    onSuccess = { pushNotes(); toast("🗑 Note deleted") },
                    onFailure = { toast("❌ ${it.message}") }
                )
            }
        }

        @JavascriptInterface
        fun executeAction(id: String) {
            lifecycleScope.launch {
                val note = notesCache[id] ?: return@launch toast("❌ note not found")
                if (note.optJSONObject("action")?.optString("type") == "launch_agent") {
                    val launched = withContext(Dispatchers.IO) {
                        engine.launchAgent(id, note.optInt("actionRevision"))
                    }
                    pushNotes()
                    launched.fold(
                        onSuccess = { toast("🤖 Agent started: ${it.optJSONObject("agent")?.optString("name").orEmpty()}") },
                        onFailure = { toast("❌ ${it.message}") }
                    )
                    return@launch
                }
                val result = withContext(Dispatchers.IO) { ActionExecutor.execute(this@MainActivity, note) }
                result.fold(
                    onSuccess = { desc ->
                        val patch = withContext(Dispatchers.IO) {
                            engine.updateNote(id, org.json.JSONObject().put("action_status", "executed"))
                        }
                        pushNotes()
                        patch.fold(
                            onSuccess = { toast("✅ $desc") },
                            onFailure = { toast("⚠ $desc — sync failed: ${it.message}") }
                        )
                    },
                    onFailure = { toast("❌ ${it.message}") }
                )
            }
        }

        @JavascriptInterface
        fun dismissAction(id: String) {
            lifecycleScope.launch {
                // Always try cancel — no-op if no AlarmManager/ReminderStore entry
                ActionExecutor.cancelReminder(this@MainActivity, id)
                val patch = withContext(Dispatchers.IO) {
                    engine.updateNote(id, org.json.JSONObject().put("action_status", "dismissed"))
                }
                pushNotes()
                patch.fold(
                    onSuccess = { toast("Action dismissed") },
                    onFailure = { toast("❌ ${it.message}") }
                )
            }
        }

        @JavascriptInterface
        fun openProjects() {
            lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) { engine.fetchProjects() }
                result.fold(
                    onSuccess = { js("uiProjects($it)") },
                    onFailure = { js("uiProjectsError(${JSONObject.quote(apiMessage(it))})") }
                )
            }
        }

        @JavascriptInterface
        fun openAddProject() {
            lifecycleScope.launch {
                val result = withContext(Dispatchers.IO) { engine.fetchProjectCandidates() }
                result.fold(
                    onSuccess = { js("uiCandidates($it)") },
                    onFailure = { js("uiProjectsError(${JSONObject.quote(apiMessage(it))})") }
                )
            }
        }

        @JavascriptInterface
        fun addProject(cwd: String, name: String) {
            lifecycleScope.launch {
                js("uiBusy(true)")
                val result = withContext(Dispatchers.IO) { engine.addProject(cwd, name) }
                js("uiBusy(false)")
                result.fold(
                    onSuccess = { js("uiProjectAdded($it)"); toast("✅ Project added: ${it.optString("name")}") },
                    onFailure = { toast("❌ ${apiMessage(it)}") }
                )
            }
        }

        @JavascriptInterface
        fun refreshAgentStatus() = pushAgentStatus()

        @JavascriptInterface
        fun sendText(text: String) {
            runOnUiThread {
                js("uiProcessing(true)")
                UploadService.sendText(this@MainActivity, text)
            }
        }

        @JavascriptInterface
        fun saveAliases(id: String, json: String) {
            lifecycleScope.launch {
                js("uiBusy(true)")
                val result = withContext(Dispatchers.IO) {
                    runCatching { JSONObject(json).getJSONArray("aliases") }.mapCatching { aliases ->
                        engine.updateProjectAliases(id, aliases).getOrThrow()
                    }
                }
                js("uiBusy(false)")
                result.fold(
                    onSuccess = { js("uiProjectSaved($it)"); toast("✅ Aliases saved") },
                    onFailure = { toast("❌ ${apiMessage(it)}") }
                )
            }
        }
    }

    /** The backend's own error text when it sent one ("agent router is not configured", ...). */
    private fun apiMessage(e: Throwable): String = when (e) {
        is ApiException -> e.apiError ?: e.message.orEmpty()
        is IOException -> "voxnotes server unreachable"
        else -> e.message ?: e.toString()
    }

    private fun js(call: String) {
        binding.webView.post { binding.webView.evaluateJavascript(call, null) }
    }

    private fun checkServers() {
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { engine.checkServers() }
            result.fold(
                onSuccess = { modelName ->
                    serverReady = true
                    js("uiServerReady(true)")
                    toast("✅ dab0x1 ready — $modelName")
                },
                onFailure = {
                    serverReady = false
                    js("uiServerReady(false)")
                    toast("❌ Server: ${it.message}")
                }
            )
        }
    }

    private fun startRecording() {
        if (!recorder.hasPermission) {
            requestPermissions.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
            return
        }
        currentPcmFile = recorder.startRecording() ?: return
        isRecording = true
        recordStartMs = System.currentTimeMillis()
        js("uiStartRec()")

        levelJob = lifecycleScope.launch {
            while (isActive) {
                js("uiLevel(${recorder.peakLevel})")
                delay(70)
            }
        }
    }

    private fun stopAndProcess() {
        isRecording = false
        levelJob?.cancel()
        recorder.stopRecording()
        js("uiStopRec()")

        val pcm = currentPcmFile ?: return
        val durationSec = (System.currentTimeMillis() - recordStartMs) / 1000
        if (durationSec < 1) {
            pcm.delete()
            return
        }
        if (!autoTranscribe) {
            pcm.delete()
            toast("Auto-transcribe OFF — recording discarded")
            return
        }
        if (!serverReady) {
            pcm.delete()
            toast("❌ Server unreachable — note lost")
            checkServers()
            return
        }

        js("uiProcessing(true)")
        UploadService.sendAudio(this, pcm, durationSec)
    }

    /** Notes live server-side now — fetch notes + topics and hand them to the UI. */
    private fun pushNotes() {
        lifecycleScope.launch {
            val notes = withContext(Dispatchers.IO) { engine.fetchNotes() }
            notes.fold(
                onSuccess = {
                    notesCache.clear()
                    for (i in 0 until it.length()) {
                        val n = it.getJSONObject(i)
                        notesCache[n.getString("id")] = n
                    }
                    js("uiNotes($it)")
                    // uiNotes clears the processing card; uploads may still be running.
                    if (UploadService.pending > 0) js("uiProcessing(true)")
                    openOnLoad?.let { id ->
                        openOnLoad = null
                        js("openNoteById(${JSONObject.quote(id)})")
                    }
                    if (notesCache.values.any { n -> n.optJSONObject("agent") != null }) pushAgentStatus()
                },
                onFailure = { toast("⚠ Notes: ${it.message}") }
            )
            withContext(Dispatchers.IO) { engine.fetchTopics() }
                .onSuccess { js("uiTopics($it)") }
        }
    }

    /** Best effort: when the router is off or unreachable the notes just keep the task name, without a state LED. */
    private fun pushAgentStatus() {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { engine.fetchAgentStatuses() }
                .onSuccess { js("uiAgentStatus($it)") }
        }
    }

    private companion object {
        val NOTE_ID = Regex("^[0-9a-fA-F-]{1,64}$")
    }

    private fun toast(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
    }

    override fun onDestroy() {
        super.onDestroy()
        engine.cancel()
        if (isRecording) recorder.stopRecording()
    }
}
