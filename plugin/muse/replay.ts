// Runs the detectors of gestures.ts on a recording of npm run muse:record,
// and counts the hits and the false alarms.
//
//   npm run muse:replay                 the newest file in muse/recordings/
//   npm run muse:replay -- <file.csv>

import fs from 'node:fs'
import path from 'node:path'
import { Gestures, type GestureKind } from './gestures.ts'

export interface Replay {
  trials: Record<string, { asked: number; hit: number }>
  falseAlarms: { kind: GestureKind; ms: number; during: string }[]
  seconds: number
  accSamples: number
}

const WINDOW_MS = 4400 // a signal counts for its prompt if it comes in this time

export function replay(file: string, fsHz = 256): Replay {
  const g = new Gestures()
  const marks: { ms: number; label: string }[] = []
  const found: { kind: GestureKind; ms: number }[] = []
  let now = 0
  let contact: number[] | null = null
  let first = NaN
  let accSamples = 0
  g.onGesture = (kind) => found.push({ kind, ms: now })
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const p = line.split(',')
    const ms = Number(p[0])
    if (p.length < 3 || !Number.isFinite(ms)) continue
    now = ms
    if (Number.isNaN(first)) first = ms
    const values = p.slice(2).map(Number)
    if (p[1] === 'eeg') g.eeg(values, fsHz, contact)
    else if (p[1] === 'acc') {
      accSamples++
      g.acc(values, ms)
    } else if (p[1] === 'hsi') contact = values
    else if (p[1] === 'mark') marks.push({ ms, label: p[2] })
  }
  const out: Replay = { trials: {}, falseAlarms: [], seconds: (now - first) / 1000, accSamples }
  const used = new Set<number>()
  for (const m of marks) {
    if (!m.label.startsWith('now:')) continue
    const kind = m.label.slice(4)
    const t = (out.trials[kind] ??= { asked: 0, hit: 0 })
    t.asked++
    // The network adds delay, so a signal can show some time after the prompt.
    const i = found.findIndex((f, k) => !used.has(k) && f.kind === kind && f.ms >= m.ms && f.ms < m.ms + WINDOW_MS + 700)
    if (i >= 0) {
      used.add(i)
      t.hit++
    }
  }
  found.forEach((f, k) => {
    if (used.has(k)) return
    const during = marks.filter((m) => m.ms <= f.ms).at(-1)?.label ?? 'start'
    out.falseAlarms.push({ ...f, during })
  })
  return out
}

export function newest(dir = path.join(import.meta.dirname, 'recordings')): string | undefined {
  if (!fs.existsSync(dir)) return undefined
  return fs.readdirSync(dir).filter((f) => f.endsWith('.csv')).sort().map((f) => path.join(dir, f)).at(-1)
}

if (import.meta.main) {
  const file = process.argv[2] ?? newest()
  if (!file) {
    console.error('No recording. Make one with: npm run muse:record')
    process.exit(1)
  }
  const r = replay(file)
  console.log(`${path.basename(file)}: ${r.seconds.toFixed(0)} seconds${r.accSamples ? '' : ', NO accelerometer data (nod and shake cannot work)'}`)
  for (const [kind, t] of Object.entries(r.trials)) console.log(`  ${kind.padEnd(8)} ${t.hit} of ${t.asked}`)
  console.log(`  false alarms: ${r.falseAlarms.length}`)
  for (const f of r.falseAlarms) console.log(`    ${f.kind} at ${(f.ms / 1000).toFixed(1)} s, during ${f.during}`)
}
