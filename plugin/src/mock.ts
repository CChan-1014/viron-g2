// Mock sensor page: sliders or a scripted walk in place of the phone.

import { feedUrl, openFeed } from './feed.ts'
import { scenario, type Readings } from './scenario.ts'
import type { SeenObject, SenseFrame } from './types.ts'

const $ = (id: string) => document.getElementById(id) as HTMLElement
const RANGE = 5
const KEYS = ['left', 'ahead', 'right', 'drop', 'step'] as const
type Key = (typeof KEYS)[number]

const manual: Record<Key, number | null> = { left: null, ahead: null, right: null, drop: null, step: null }
let person = false
let sending = true
let walkStart: number | null = null
let latest: Readings | null = null
let viewWanted = 0 // time of the last picture request from the plugin
let moving = true // the wearer walks
let stoodAt = 0 // when the wearer stopped
const waiting: string[] = [] // notes that wait for a pause

// Sliders
const inputs = {} as Record<Key, HTMLInputElement>
const outputs = {} as Record<Key, HTMLOutputElement>
for (const k of KEYS) {
  const row = document.createElement('div')
  row.className = 'row'
  const label = document.createElement('label')
  label.htmlFor = `s-${k}`
  label.textContent = k[0].toUpperCase() + k.slice(1)
  const input = document.createElement('input')
  input.type = 'range'
  input.id = `s-${k}`
  input.min = '0.3'
  input.max = String(RANGE + 0.1)
  input.step = '0.1'
  input.value = input.max
  const out = document.createElement('output')
  out.textContent = 'none'
  input.addEventListener('input', () => {
    const v = Number(input.value)
    manual[k] = v > RANGE ? null : v
    show()
  })
  row.append(label, input, out)
  $('sliders').append(row)
  inputs[k] = input
  outputs[k] = out
}

function show(r: Readings | null = null): void {
  for (const k of KEYS) {
    const v = r ? r[k] : manual[k]
    outputs[k].textContent = v == null ? 'none' : `${v.toFixed(1)} m`
    if (r) inputs[k].value = String(v ?? RANGE + 0.1)
  }
}

function readings(): Readings | null {
  if (walkStart != null) {
    const r = scenario((performance.now() - walkStart) / 1000)
    if (r) show(r)
    return r
  }
  return { ...manual, people: person && manual.ahead != null ? [{ d: manual.ahead, side: 'C' }] : [] }
}

// The phone finds things with the camera. The mock has one thing: the block
// ahead. Its frame is where `drawPicture` draws the block.
function aheadBlock(r: Readings): { x: number; y: number; w: number; h: number } | null {
  if (r.ahead == null) return null
  const size = Math.min(130, 150 / r.ahead)
  return { x: 144 - size / 4, y: 104 - size, w: size / 2, h: size }
}

function objects(r: Readings): SeenObject[] {
  const b = aheadBlock(r)
  if (!b || r.ahead == null) return []
  const name = r.people.some((p) => p.side === 'C') ? 'Person' : 'Box'
  // Picture pixels to the upright camera image: the picture is the middle
  // band of that image (0.375 of its height).
  const y = (v: number) => 0.3125 + (v / 144) * 0.375
  return [{ id: 1, name, d: r.ahead, x: b.x / 288, y: y(b.y), w: b.w / 288, h: (b.h / 144) * 0.375 }]
}

const press = (id: string, on: boolean) => $(id).setAttribute('aria-pressed', String(on))

$('send').addEventListener('click', () => {
  sending = !sending
  press('send', sending)
  $('send').textContent = sending ? 'Sending' : 'Stopped'
})
$('walk').addEventListener('click', () => {
  walkStart = walkStart == null ? performance.now() : null
  press('walk', walkStart != null)
  $('walk').textContent = walkStart != null ? 'Stop walk' : 'Play walk'
  if (walkStart == null) show()
})
$('person').addEventListener('click', () => {
  person = !person
  press('person', person)
})
$('moving').addEventListener('click', () => {
  moving = !moving
  if (!moving) stoodAt = performance.now()
  press('moving', moving)
  $('moving').textContent = moving ? 'Wearer walks' : 'Wearer stands'
})
// The phone holds a note until the wearer has paused. The mock does the same.
// The note also goes out as `note`, for a real phone on the same relay.
$('note-send').addEventListener('click', () => {
  const text = ($('note') as HTMLInputElement).value.trim()
  if (!text) return
  waiting.push(text)
  feed.send({ type: 'note', text })
  noteState()
})
function noteState(): void {
  $('note-state').textContent = waiting.length
    ? `${waiting.length} note${waiting.length > 1 ? 's wait' : ' waits'} until the wearer stands.`
    : 'No note waits.'
}
let noteOut = 0
setInterval(() => {
  const now = performance.now()
  if (moving || !waiting.length || now - stoodAt < 1000 || now - noteOut < 6000) return
  noteOut = now
  feed.send({ type: 'show', text: waiting.shift()!, seconds: 8 })
  noteState()
}, 250)

$('reset').addEventListener('click', () => {
  for (const k of KEYS) {
    manual[k] = null
    inputs[k].value = inputs[k].max
  }
  show()
})

const feed = openFeed(feedUrl('sensor'), {
  message(m) {
    if (m?.type === 'sos' && typeof m.want === 'boolean') {
      // The mock stands in for the phone: it says that the capture changed.
      feed.send({ type: 'sos', on: m.want, pictures: 0 })
    } else if (m?.type === 'view') {
      viewWanted = performance.now()
    } else if (m?.type === 'hud') {
      for (const k of ['left', 'mid', 'right', 'foot'] as const) $(`m-${k}`).textContent = m[k] ?? ''
      $('mirror').dataset.level = String(m.level ?? 0)
      $('mirror').dataset.mode = String(m.mode ?? 'quiet')
    } else if (m?.type === 'peers') {
      $('peers').textContent = m.display
        ? `Glasses plugin connected (${m.display}). Mode: tap a temple to switch.`
        : 'Connected to the relay. No glasses plugin yet.'
      if (!m.display) for (const k of ['left', 'mid', 'right', 'foot'] as const) $(`m-${k}`).textContent = ''
    }
  },
  state(open) {
    if (!open) $('peers').textContent = 'Not connected'
  },
})

setInterval(() => {
  if (!sending) return
  const r = readings()
  latest = r
  if (!r) return // the scripted walk has a part where the sensor is silent
  const frame: SenseFrame = {
    type: 'sense', t: Date.now(), src: 'mock', range: RANGE, fps: 10, track: 'normal', ...r, objects: objects(r),
    moved: moving ? 2 : 0,
  }
  feed.send(frame)
}, 100)

// Picture mode: the phone sends a camera or depth picture. The mock draws a
// simple depth picture from the readings: near things are bright.
const canvas = document.createElement('canvas')
canvas.width = 288
canvas.height = 144
const ctx = canvas.getContext('2d')!

function drawPicture(r: Readings): void {
  const shade = (d: number) => `hsl(0 0% ${Math.round(20 + 75 * (1 - Math.min(1, d / RANGE)) ** 2)}%)`
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, 288, 144)
  // Floor: bright near the wearer, dark far away.
  for (let y = 80; y < 144; y += 4) {
    ctx.fillStyle = shade(RANGE * (1 - (y - 80) / 80))
    ctx.fillRect(0, y, 288, 4)
  }
  if (r.drop != null) {
    const y = 144 - (1 - r.drop / RANGE) * 64
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 80, 288, Math.max(0, y - 80))
  }
  if (r.step != null) {
    const y = 144 - (1 - r.step / RANGE) * 64
    ctx.fillStyle = shade(r.step * 0.6)
    ctx.fillRect(40, y - 8, 208, 8)
  }
  const block = (d: number | null, x: number) => {
    if (d == null) return
    const size = Math.min(130, 150 / d)
    ctx.fillStyle = shade(d)
    ctx.fillRect(x - size / 4, 104 - size, size / 2, size)
  }
  block(r.left, 56)
  block(r.right, 232)
  block(r.ahead, 144)

  // Frame and label for the thing ahead, as the phone draws them.
  const b = aheadBlock(r)
  const thing = objects(r)[0]
  if (!b || !thing) return
  const x = Math.round(b.x) - 3
  const y = Math.max(15, Math.round(b.y) - 3)
  const w = Math.round(b.w) + 6
  const h = Math.min(142, Math.round(b.y + b.h) + 3) - y
  ctx.lineWidth = 4
  ctx.strokeStyle = '#000'
  ctx.strokeRect(x, y, w, h)
  ctx.lineWidth = 2
  ctx.strokeStyle = '#fff'
  ctx.strokeRect(x, y, w, h)
  const label = `${thing.name} ${thing.d!.toFixed(1)} m`
  ctx.font = 'bold 12px Helvetica, Arial, sans-serif'
  const width = Math.ceil(ctx.measureText(label).width) + 6
  ctx.fillStyle = '#fff'
  ctx.fillRect(x - 1, y - 14, width, 14)
  ctx.fillStyle = '#000'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, x + 2, y - 6.5)
}

setInterval(() => {
  if (!sending || !latest || performance.now() - viewWanted > 3000) return
  drawPicture(latest)
  const png = canvas.toDataURL('image/png').split(',')[1]
  feed.send({ type: 'image', t: Date.now(), kind: 'mock', w: 288, h: 144, png })
  ;($('m-img') as HTMLImageElement).src = `data:image/png;base64,${png}`
}, 500)
