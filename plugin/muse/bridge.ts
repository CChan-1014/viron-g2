// Muse bridge: MuseLog on the phone --> OSC over Wi-Fi --> this program -->
// Viron feed relay --> glasses plugin.
//
//   npm run muse                      relay on localhost:5173, OSC on port 5000
//   npm run muse -- --host 192.168.1.20:5173 --port 5001
//
// In MuseLog: connect the headband, open OSC Streaming Settings, set Target IP
// to the address that this program prints, port 5000, "Full-rate raw EEG" on,
// then Start Streaming. MuseLog must stay in the foreground.
//
// MuseLog is not changed. This program reads the stream that MuseLog already
// sends, and sends one `muse` message to the feed 2 times a second. A
// deliberate signal of the wearer (2 jaw clenches, 2 blinks, a nod, a shake
// of the head) goes to the feed as a `gesture` message when it occurs.

import dgram from 'node:dgram'
import os from 'node:os'
import { MuseBrain, type Rules } from './brain.ts'
import { decodeOsc } from './osc.ts'

export interface BridgeOptions {
  oscPort?: number // 0 = any free port
  relay?: string // host:port of the feed relay
  sendMs?: number
  rules?: Partial<Rules>
  log?: (line: string) => void
  // Each raw message of the headband, for a recording (muse/record.ts).
  tap?: (address: string, values: number[], now: number) => void
}

export interface Bridge {
  oscPort: number
  brain: MuseBrain
  close(): Promise<void>
}

const numbers = (args: unknown[]): number[] => args.filter((a): a is number => typeof a === 'number')

export function lanAddress(): string | undefined {
  const found: { name: string; address: string }[] = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) found.push({ name, address: a.address })
  }
  // Wi-Fi on a Mac is usually en0.
  return (found.find((f) => f.name === 'en0') ?? found[0])?.address
}

export async function startBridge(opts: BridgeOptions = {}): Promise<Bridge> {
  const log = opts.log ?? (() => {})
  const relay = opts.relay ?? 'localhost:5173'
  const brain = new MuseBrain(opts.rules)
  let closed = false
  let legacy = 0 // messages in MuseLog's old format, which has no raw EEG
  // A deliberate signal goes to the feed immediately: it must not wait for
  // the next state message.
  brain.gestures.onGesture = (kind) => {
    log(`gesture   ${kind}`)
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'gesture', kind, t: Date.now(), src: 'muselog-osc' }))
  }

  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  udp.on('message', (data) => {
    const now = performance.now()
    for (const m of decodeOsc(data)) {
      if (opts.tap && m.address.startsWith('/muse/')) opts.tap(m.address, numbers(m.args), now)
      if (m.address === '/muse/eeg') brain.eeg(numbers(m.args), now)
      else if (m.address === '/muse/elements/horseshoe') brain.horseshoe(numbers(m.args), now)
      else if (m.address === '/muse/acc') brain.acc(numbers(m.args), now)
      else if (/^\/person\d+\/eeg$/.test(m.address) && legacy++ === 0) {
        log('MuseLog sends its old OSC format, which has no raw EEG. Set the OSC format to SnowballArcade.')
      }
    }
  })
  await new Promise<void>((resolve, reject) => {
    udp.once('error', reject)
    udp.bind(opts.oscPort ?? 5000, () => resolve())
  })

  let ws: WebSocket | null = null
  let linked = false
  const connect = (): void => {
    if (closed) return
    const s = new WebSocket(`ws://${relay}/feed?role=sensor`)
    ws = s
    s.onopen = () => {
      linked = true
      log(`Connected to the relay at ${relay}`)
    }
    s.onclose = () => {
      if (linked) log(`Lost the relay at ${relay}`)
      linked = false
      if (!closed) setTimeout(connect, 1000)
    }
    s.onerror = () => s.close()
  }
  connect()

  const timer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(brain.message(performance.now(), Date.now())))
  }, opts.sendMs ?? 500)

  return {
    oscPort: udp.address().port,
    brain,
    close: async () => {
      closed = true
      clearInterval(timer)
      ws?.close()
      await new Promise<void>((resolve) => udp.close(() => resolve()))
    },
  }
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name)
    return i > 0 ? process.argv[i + 1] : undefined
  }
  const port = Number(arg('--port') ?? 5000)
  const bridge = await startBridge({ oscPort: port, relay: arg('--host'), log: console.log }).catch((e) => {
    console.error(`Cannot listen for OSC on UDP port ${port}: ${e.message}`)
    process.exit(1)
  })
  console.log(`
Muse bridge is ready.
In MuseLog, OSC Streaming Settings:  Target IP ${lanAddress() ?? '(this computer)'}   Port ${bridge.oscPort}   Full-rate raw EEG: on
`)
  let last = ''
  setInterval(() => {
    const m = bridge.brain.message(performance.now(), Date.now())
    const line =
      m.state === 'ok'
        ? `ok        level ${Math.round((m.level ?? 0) * 100)}%  index ${m.index?.toFixed(2)}  contact ${m.contact?.join(' ')}  ${m.rate} samples/s`
        : m.state === 'settling'
        ? `settling  ${Math.round(m.ready * 100)}%  contact ${m.contact?.join(' ')}  ${m.rate ?? '?'} samples/s`
        : `no claim  ${m.reason}`
    if (line !== last) console.log(line)
    last = line
  }, 2000)
}
