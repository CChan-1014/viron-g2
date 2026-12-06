// Feed relay: every JSON message from one client goes to all other clients.
//
// Clients connect to ws://<host>:<port>/feed?role=<role>
//   role=sensor   the phone sensing app (or the mock sensor)
//   role=display  the glasses plugin
//   role=monitor  anything that only listens
//
// The relay has no login. Use it only on a network you trust.

import { WebSocketServer } from 'ws'

export function attachRelay(httpServer, { path = '/feed', log = () => {} } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  const clients = new Map() // socket -> { role, since, received }
  let lastHud = null

  const count = () => {
    const n = { sensor: 0, display: 0, monitor: 0 }
    for (const c of clients.values()) n[c.role] = (n[c.role] ?? 0) + 1
    return n
  }
  const broadcast = (text, except) => {
    for (const ws of clients.keys()) if (ws !== except && ws.readyState === ws.OPEN) ws.send(text)
  }
  const announce = () => broadcast(JSON.stringify({ type: 'peers', ...count() }), null)

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://relay')
    if (url.pathname !== path) return // not ours (for example the Vite hot-reload socket)
    wss.handleUpgrade(req, socket, head, (ws) => {
      const asked = url.searchParams.get('role')
      const role = asked === 'sensor' || asked === 'display' ? asked : 'monitor'
      clients.set(ws, { role, since: Date.now(), received: 0 })
      ws.isAlive = true
      log(`feed: ${role} connected from ${req.socket.remoteAddress}`)
      if (lastHud && role !== 'display') ws.send(lastHud)
      announce()

      ws.on('pong', () => (ws.isAlive = true))
      ws.on('message', (data, isBinary) => {
        if (isBinary) return
        const text = data.toString()
        let msg
        try {
          msg = JSON.parse(text)
        } catch {
          return
        }
        clients.get(ws).received++
        if (msg && msg.type === 'hud') lastHud = text
        broadcast(text, ws)
      })
      ws.on('close', () => {
        clients.delete(ws)
        log(`feed: ${role} disconnected`)
        if (role === 'display') lastHud = null
        announce()
      })
      ws.on('error', () => ws.terminate())
    })
  })

  // Drops clients that went away without closing the socket.
  const timer = setInterval(() => {
    for (const ws of clients.keys()) {
      if (!ws.isAlive) {
        ws.terminate()
        continue
      }
      ws.isAlive = false
      ws.ping()
    }
  }, 5000)
  httpServer.on('close', () => clearInterval(timer))

  return {
    status: () => ({
      peers: count(),
      clients: [...clients.values()].map((c) => ({ role: c.role, seconds: Math.round((Date.now() - c.since) / 1000), received: c.received })),
    }),
  }
}
