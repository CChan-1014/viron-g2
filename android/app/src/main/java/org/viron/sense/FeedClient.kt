package org.viron.sense

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * WebSocket link to the feed relay. Reconnects by itself (0.5 s, then up to
 * 3 s between tries). A ping each 2 seconds finds a dead link.
 *
 * If the network is slow, old frames are dropped: a message is sent only when
 * the OkHttp send queue is empty, and while it is not, only the newest message
 * of each kind waits. So there is never a backlog.
 */
class FeedClient {
    var onOpen: ((Boolean) -> Unit)? = null     // on an OkHttp thread
    var onText: ((String) -> Unit)? = null      // on an OkHttp thread
    var onError: ((String) -> Unit)? = null     // why the link failed; "" when it is up again

    private val client = OkHttpClient.Builder()
        .pingInterval(2, TimeUnit.SECONDS)
        .connectTimeout(3, TimeUnit.SECONDS)
        .build()
    private val timer = Executors.newSingleThreadScheduledExecutor()
    private val lock = Any()
    private var socket: WebSocket? = null
    private var url: String? = null
    private var wanted = false
    private var isOpen = false
    private var backoff = MIN_BACKOFF
    private var generation = 0
    private val waiting = LinkedHashMap<String, String>()

    fun connect(url: String) = synchronized(lock) {
        closeLocked()
        this.url = url
        wanted = true
        backoff = MIN_BACKOFF
        openLocked()
    }

    fun disconnect() = synchronized(lock) {
        wanted = false
        closeLocked()
    }

    /** Sends a text message. Sense frames go first. */
    fun send(text: String, kind: String = "sense") = synchronized(lock) {
        if (!isOpen) return@synchronized
        waiting[kind] = text
        pumpLocked()
    }

    fun release() {
        disconnect()
        timer.shutdownNow()
    }

    // Private (in the lock)

    private fun openLocked() {
        val u = url ?: return
        if (!wanted || socket != null) return
        val request = try {
            Request.Builder().url(u).build()
        } catch (e: IllegalArgumentException) {
            onError?.invoke("Not a valid address: $u")
            return
        }
        socket = client.newWebSocket(request, Listener())
    }

    private fun pumpLocked() {
        val ws = socket ?: return
        // OkHttp gives no "sent" callback. queueSize() is the bytes not yet
        // written to the network: send only into an empty queue.
        if (ws.queueSize() > 0L) return
        val order = buildList {
            if ("sense" in waiting) add("sense")
            waiting.keys.filter { it != "sense" }.forEach { add(it) }
        }
        for (kind in order) {
            val text = waiting.remove(kind) ?: continue
            if (!ws.send(text)) {
                retryLocked(ws)
                return
            }
        }
    }

    private fun closeLocked() {
        generation += 1     // cancels a planned reconnect
        socket?.cancel()
        socket = null
        waiting.clear()
        setOpenLocked(false)
    }

    private fun retryLocked(ws: WebSocket) {
        if (ws !== socket) return
        closeLocked()
        if (!wanted) return
        val delay = backoff
        backoff = min(MAX_BACKOFF, backoff * 2)
        val planned = generation
        timer.schedule({
            synchronized(lock) { if (planned == generation) openLocked() }
        }, (delay * 1000).toLong(), TimeUnit.MILLISECONDS)
    }

    private fun setOpenLocked(value: Boolean) {
        if (value == isOpen) return
        isOpen = value
        onOpen?.invoke(value)
    }

    private inner class Listener : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) = synchronized(lock) {
            if (webSocket !== socket) return@synchronized
            backoff = MIN_BACKOFF
            onError?.invoke("")
            setOpenLocked(true)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (webSocket === socket) onText?.invoke(text)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            synchronized(lock) { retryLocked(webSocket) }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = synchronized(lock) {
            retryLocked(webSocket)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = synchronized(lock) {
            if (webSocket === socket && wanted) onError?.invoke(t.message ?: t.javaClass.simpleName)
            retryLocked(webSocket)
        }
    }

    companion object {
        private const val MIN_BACKOFF = 0.5
        private const val MAX_BACKOFF = 3.0

        /**
         * The feed address. The user types the address that `npm run qr`
         * prints, for example 192.168.1.20:5173. Gives null for an empty text.
         */
        fun feedUrl(host: String): String? {
            var text = host.trim()
            if (text.isEmpty()) return null
            if (!text.contains("://")) {
                if (!text.contains(":")) text += ":5173"
                text = "ws://$text/feed"
            }
            return text + (if (text.contains("?")) "&" else "?") + "role=sensor"
        }
    }
}
