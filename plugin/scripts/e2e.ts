// End-to-end check: mock sensor -> relay -> plugin -> glasses display.
//
// Needs the dev server and a plugin instance (simulator or real glasses):
//   npm run dev
//   npx evenhub-simulator http://localhost:5173 --automation-port 9898
//   node scripts/e2e.ts [--shots <folder>] [--host localhost:5173]
//
// Plays the scripted walk 2 times faster than real time and checks what the
// plugin reports back. With --shots, saves simulator screenshots.

import { mkdirSync, writeFileSync } from 'node:fs'
import { scenario } from '../src/scenario.ts'
import type { HudMsg, SenseFrame } from '../src/types.ts'

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const host = arg('--host') ?? 'localhost:5173'
const shots = arg('--shots')
const SIM = 'http://127.0.0.1:9898'
const SPEED = 2
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const ws = new WebSocket(`ws://${host}/feed?role=sensor`)
const seen: HudMsg[] = []
let displays = 0
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data))
  if (m.type === 'hud') seen.push(m)
  if (m.type === 'peers') displays = m.display
}
await new Promise<void>((res, rej) => {
  ws.onopen = () => res()
  ws.onerror = () => rej(new Error(`cannot reach the relay at ${host}`))
})
for (let i = 0; i < 150 && !displays; i++) await sleep(100)
if (!displays) {
  console.error('FAIL: no glasses plugin is connected to the relay')
  process.exit(1)
}

async function shot(name: string): Promise<void> {
  if (!shots) return
  mkdirSync(shots, { recursive: true })
  const r = await fetch(`${SIM}/api/screenshot/glasses`)
  writeFileSync(`${shots}/${name}.png`, Buffer.from(await r.arrayBuffer()))
}

// Frames go out on a timer, so that a slow screenshot does not hold them back.
const start = performance.now()
const clock = () => ((performance.now() - start) / 1000) * SPEED
const sender = setInterval(() => {
  const r = scenario(clock())
  if (!r) return
  const f: SenseFrame = { type: 'sense', t: Date.now(), src: 'mock', range: 5, fps: 10, track: 'normal', objects: [], ...r }
  ws.send(JSON.stringify(f))
}, 100)

const taken = new Set<string>()
while (clock() < 40) {
  const mid = seen.at(-1)?.mid.split('\n')[0] ?? ''
  const key = mid.replace(/[^A-Z]/g, '').toLowerCase()
  if (key && !taken.has(key)) {
    taken.add(key)
    await sleep(300) // let the simulator draw
    await shot(key)
  }
  await sleep(50)
}
clearInterval(sender)
await sleep(2500) // sensor silent: the plugin must say so
await shot('nosensor')
ws.close()

const mids = seen.map((m) => m.mid.split('\n')[0])
const order = ['● PERSON', '■ STOP', '▼ DROP', '▲ STEP UP', 'NO SENSOR']
const at = order.map((o) => mids.indexOf(o))
const lags = seen.map((m) => m.lag).filter((l): l is number => l != null)
console.log('HUD states seen:', [...new Set(mids)].map((m) => m || '(empty)').join(' | '))
console.log('Side alert seen:', seen.some((m) => m.right.includes('▶')))
console.log(`Sensor-to-plugin lag: median ${lags.sort((a, b) => a - b)[lags.length >> 1]} ms, max ${Math.max(...lags)} ms`)
const ok = at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1])) && seen.some((m) => m.right.includes('▶'))
console.log(ok ? 'PASS' : `FAIL: expected ${order.join(' then ')}`)
process.exit(ok ? 0 : 1)
