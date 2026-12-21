package com.voicenotes.poc

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Thin client for voxnotes-api on the homeserver. The whole pipeline
 * (whisper → qwen → topic detection → embedding → storage) runs server-side;
 * the app only uploads WAVs and renders what comes back.
 */
class RemoteEngine {

    @Volatile
    private var currentConnection: HttpURLConnection? = null

    /** Verifies the backend is up and returns the loaded LLM model name. */
    fun checkServers(): Result<String> = runCatching {
        val health = JSONObject(httpGet("$API_BASE/health"))
        check(health.optString("status") == "ok") { "backend not ready: $health" }
        health.optString("model", "unknown")
    }

    /** Uploads a WAV; returns the fully processed note as the API shapes it for the UI. */
    fun uploadNote(wavFile: File, durationSec: Long, deviceId: String): Result<JSONObject> = runCatching {
        val boundary = "----VoxMaster${System.nanoTime()}"
        val conn = open("$API_BASE/notes", "POST", PROCESS_TIMEOUT_MS).apply {
            setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        }
        try {
            DataOutputStream(conn.outputStream).use { out ->
                out.writeBytes("--$boundary\r\n")
                out.writeBytes("Content-Disposition: form-data; name=\"duration_sec\"\r\n\r\n$durationSec\r\n")
                out.writeBytes("--$boundary\r\n")
                out.writeBytes("Content-Disposition: form-data; name=\"device_id\"\r\n\r\n$deviceId\r\n")
                out.writeBytes("--$boundary\r\n")
                out.writeBytes("Content-Disposition: form-data; name=\"file\"; filename=\"${wavFile.name}\"\r\n")
                out.writeBytes("Content-Type: audio/wav\r\n\r\n")
                wavFile.inputStream().use { it.copyTo(out) }
                out.writeBytes("\r\n--$boundary--\r\n")
            }
            val note = JSONObject(readBody(conn))
            Log.d(TAG, "Note processed: $note")
            note
        } finally {
            conn.disconnect()
        }
    }

    /** A typed note: same analysis and routing as a recording, without whisper. */
    fun uploadText(text: String): Result<JSONObject> = runCatching {
        val conn = open("$API_BASE/notes/text", "POST", PROCESS_TIMEOUT_MS).apply {
            setRequestProperty("Content-Type", "application/json")
        }
        try {
            conn.outputStream.use { it.write(JSONObject().put("text", text).toString().toByteArray()) }
            JSONObject(readBody(conn))
        } finally {
            conn.disconnect()
        }
    }

    /** Fetches the notes list, newest first, already shaped for the UI. */
    fun fetchNotes(): Result<JSONArray> = runCatching {
        JSONArray(httpGet("$API_BASE/notes"))
    }

    /** Topics list for the edit form's autocomplete. */
    fun fetchTopics(): Result<JSONArray> = runCatching {
        JSONArray(httpGet("$API_BASE/topics"))
    }

    /**
     * Edits a note (transcript/tags/topic). PATCH via POST + override header:
     * HttpURLConnection rejects PATCH as a method.
     */
    fun updateNote(id: String, body: JSONObject): Result<JSONObject> = runCatching {
        patch("$API_BASE/notes/$id", body, PROCESS_TIMEOUT_MS)
    }

    /** Work projects known to agent-router (id, name, aliases), relayed by the backend. */
    /** `{ name: { state, status } }` for the agents the router launched. */
    fun fetchAgentStatuses(): Result<JSONObject> = runCatching {
        JSONObject(httpGet("$API_BASE/agents/status", ROUTER_TIMEOUT_MS)).getJSONObject("agents")
    }

    fun fetchProjects(): Result<JSONArray> = runCatching {
        JSONArray(httpGet("$API_BASE/projects", ROUTER_TIMEOUT_MS))
    }

    /** `{ roots, candidates: [{ cwd, root, folder }] }`: folders under the router's roots that are not projects yet. */
    fun fetchProjectCandidates(): Result<JSONObject> = runCatching {
        JSONObject(httpGet("$API_BASE/projects/candidates", ROUTER_TIMEOUT_MS))
    }

    /** Adds a project for one of the candidate folders; the router derives the id from [name]. */
    fun addProject(cwd: String, name: String): Result<JSONObject> = runCatching {
        val conn = open("$API_BASE/projects", "POST", ROUTER_TIMEOUT_MS).apply {
            setRequestProperty("Content-Type", "application/json")
        }
        try {
            conn.outputStream.use {
                it.write(JSONObject().put("cwd", cwd).put("name", name).toString().toByteArray())
            }
            JSONObject(readBody(conn))
        } finally {
            conn.disconnect()
        }
    }

    /** Replaces a project's aliases; the router normalises them and returns the stored project. */
    fun updateProjectAliases(id: String, aliases: JSONArray): Result<JSONObject> = runCatching {
        val path = URLEncoder.encode(id, "UTF-8")
        patch("$API_BASE/projects/$path", JSONObject().put("aliases", aliases), ROUTER_TIMEOUT_MS)
    }

    /** Starts the agent proposed on this note. The server marks the action executed itself. */
    fun launchAgent(id: String, revision: Int): Result<JSONObject> = runCatching {
        val conn = open("$API_BASE/notes/$id/actions/launch", "POST", LAUNCH_TIMEOUT_MS).apply {
            setRequestProperty("Content-Type", "application/json")
        }
        try {
            conn.outputStream.use {
                it.write(JSONObject().put("action_revision", revision).toString().toByteArray())
            }
            JSONObject(readBody(conn))
        } finally {
            conn.disconnect()
        }
    }

    fun deleteNote(id: String): Result<Unit> = runCatching {
        val conn = open("$API_BASE/notes/$id", "DELETE", CONNECT_TIMEOUT_MS)
        try { readBody(conn) } finally { conn.disconnect() }
        Unit
    }

    fun cancel() {
        currentConnection?.disconnect()
    }

    // --- HTTP helpers ---

    private fun open(url: String, method: String, readTimeoutMs: Int): HttpURLConnection {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            doOutput = method == "POST"
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = readTimeoutMs
        }
        currentConnection = conn
        return conn
    }

    private fun readBody(conn: HttpURLConnection): String {
        val code = conn.responseCode
        val body = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader()?.readText().orEmpty()
        if (code !in 200..299) {
            val apiError = runCatching { JSONObject(body).optString("error") }.getOrNull()?.ifEmpty { null }
            throw ApiException(code, apiError, "HTTP $code from ${conn.url}: ${body.take(300)}")
        }
        return body
    }

    private fun httpGet(url: String, readTimeoutMs: Int = CONNECT_TIMEOUT_MS): String {
        val conn = open(url, "GET", readTimeoutMs)
        return try { readBody(conn) } finally { conn.disconnect() }
    }

    /** PATCH via POST + override header: HttpURLConnection rejects PATCH as a method. */
    private fun patch(url: String, body: JSONObject, readTimeoutMs: Int): JSONObject {
        val conn = open(url, "POST", readTimeoutMs).apply {
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("X-HTTP-Method-Override", "PATCH")
        }
        try {
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            return JSONObject(readBody(conn))
        } finally {
            conn.disconnect()
        }
    }

    companion object {
        private const val TAG = "RemoteEngine"

        // voxnotes-api on dab0x1 via Tailscale
        private const val API_BASE = "http://100.111.10.46:8030"

        private const val CONNECT_TIMEOUT_MS = 5_000
        private const val PROCESS_TIMEOUT_MS = 300_000
        private const val LAUNCH_TIMEOUT_MS = 30_000
        /** Above the backend's own 15 s timeout towards agent-router, so its 502 reaches the UI. */
        private const val ROUTER_TIMEOUT_MS = 20_000
    }
}

/** Non-2xx answer from voxnotes-api; [apiError] is the JSON `error` field when there is one. */
class ApiException(val code: Int, val apiError: String?, message: String) : IOException(message)
