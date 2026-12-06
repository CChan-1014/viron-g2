// WebSocket link to the relay. Reconnects by itself.

export interface Feed {
  send(msg: object): void
  close(): void
}

export function openFeed(url: string, on: { message(msg: any): void; state(open: boolean): void }): Feed {
  let ws: WebSocket | null = null
  let closed = false
  let delay = 500

  const connect = () => {
    if (closed) return
    const s = new WebSocket(url)
    ws = s
    s.onopen = () => {
      delay = 500
      on.state(true)
    }
    s.onmessage = (e) => {
      if (typeof e.data !== 'string') return
      try {
        on.message(JSON.parse(e.data))
      } catch {
        // Not JSON: ignore.
      }
    }
    s.onclose = () => {
      if (ws === s) ws = null
      on.state(false)
      if (!closed) setTimeout(connect, delay)
      delay = Math.min(delay * 1.6, 3000)
    }
    s.onerror = () => s.close()
  }
  connect()

  return {
    send(msg) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    },
    close() {
      closed = true
      ws?.close()
    },
  }
}

// Default: the relay on the server that served this page (the dev server).
// Override with ?feed=ws://host:port/feed, or VITE_FEED_URL for a packaged app.
export function feedUrl(role: string): string {
  const fromQuery = new URLSearchParams(location.search).get('feed')
  const base =
    fromQuery ||
    (import.meta.env.VITE_FEED_URL as string | undefined) ||
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/feed`
  return `${base}${base.includes('?') ? '&' : '?'}role=${role}`
}
