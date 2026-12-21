// Viron P0 plugin for Even G2.
//
//   phone sensing app --> relay --> this plugin --> glasses
//
// Tap: next mode (quiet, live, frames, picture). Long press: read a sign.
// Double-tap: exit. Swipe: silent SOS question, then tap for yes.

import { OsEventTypeList, waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { feedUrl, openFeed } from './feed.ts'
import { toFrames, CANVAS, type FrameBox } from './frames.ts'
import { Hud, type Layout } from './hud.ts'
import { Intent, type Signal } from './intent.ts'
import { LIMITS, Policy } from './policy.ts'
import { toImageMsg, toMuseMsg, toSenseFrame, toShowMsg, type HudMsg, type HudState, type Mode } from './types.ts'

const $ = (id: string) => document.getElementById(id) as HTMLElement

const MODES: Mode[] = ['quiet', 'live', 'track', 'view']
const MODE_NAMES: Record<Mode, string> = { quiet: 'Quiet', live: 'Live', track: 'Frames', view: 'Picture' }
const LAYOUTS: Record<Mode, Layout> = { quiet: 'text', live: 'text', track: 'track', view: 'view' }

const policy = new Policy()
const intent = new Intent()
let hud: Hud | null = null
let lag: number | null = null
let linkOpen = false
let lastEcho = ''
let lastTap = 0
let frameAt = 0 // time of the last sensor frame

// The page in the phone WebView mirrors the glasses, so that a helper can see
// what the wearer sees.
function mirror(s: HudState): void {
  for (const k of ['left', 'mid', 'right', 'foot'] as const) $(`m-${k}`).textContent = s[k]
  $('mirror').dataset.level = String(s.level)
  $('mirror').dataset.mode = policy.mode
  $('mode').textContent = MODE_NAMES[policy.mode]
  $('lag').textContent = lag != null ? `${Math.round(lag)} ms` : 'no data'
  $('muse').textContent = policy.museLong(performance.now())
  $('sos-state').textContent = intent.status(performance.now())
}

// Frames mode: a frame around each thing that the phone follows.
function showFrames(frames: FrameBox[]): void {
  hud?.setFrames(frames)
  const box = $('m-frames')
  while (box.children.length > frames.length) box.lastElementChild!.remove()
  frames.forEach((f, i) => {
    const el = (box.children[i] ?? box.appendChild(document.createElement('div'))) as HTMLElement
    el.className = 'frame'
    el.style.left = `${(f.x / CANVAS.w) * 100}%`
    el.style.top = `${(f.y / CANVAS.h) * 100}%`
    el.style.width = `${(f.w / CANVAS.w) * 100}%`
    el.style.height = `${(f.h / CANVAS.h) * 100}%`
    el.textContent = f.label
  })
}

function tick(): void {
  const now = performance.now()
  policy.overlay = intent.text(now)
  policy.mark = intent.sos ? '●' : ''
  const s = policy.render(now)
  hud?.set(s)
  mirror(s)
  // No frames from old data: the sensor is silent, or the mode is different.
  if (policy.mode !== 'track' || now - frameAt > 1500) showFrames([])
  const echo = JSON.stringify([s, policy.mode])
  if (echo !== lastEcho) {
    lastEcho = echo
    const msg: HudMsg = { type: 'hud', t: Date.now(), mode: policy.mode, lag, ...s }
    feed.send(msg)
  }
}

function toggleMode(): void {
  // One tap can arrive as two events. Ignore the second one.
  const now = performance.now()
  if (now - lastTap < 250) return
  lastTap = now
  setMode(MODES[(MODES.indexOf(policy.mode) + 1) % MODES.length])
}

function setMode(mode: Mode): void {
  if (mode === policy.mode) return
  policy.mode = mode
  hud?.setLayout(LAYOUTS[mode])
  if (mode !== 'view') ($('m-img') as HTMLImageElement).removeAttribute('src')
  tick()
}

const url = feedUrl('display')
$('feed').textContent = url
const feed = openFeed(url, {
  message(m) {
    // The phone app can select the mode, so that a tap on the temple is not
    // the only way.
    if (m?.type === 'mode') {
      if (MODES.includes(m.mode)) setMode(m.mode)
      return
    }
    // A note that waited for a pause, or the text of a sign.
    const shown = toShowMsg(m)
    if (shown) {
      policy.show(shown.text, shown.seconds, performance.now())
      tick()
      return
    }
    const image = toImageMsg(m)
    if (image) {
      if (policy.mode !== 'view') return
      hud?.image(Uint8Array.from(atob(image.png), (c) => c.charCodeAt(0)))
      ;($('m-img') as HTMLImageElement).src = `data:image/png;base64,${image.png}`
      return
    }
    // The phone started the test cue: show it at the same time.
    if (m?.type === 'test') {
      showTest()
      return
    }
    // A deliberate signal of the wearer, from the Muse bridge.
    if (m?.type === 'gesture') {
      if (['clench2', 'blink2', 'nod', 'shake'].includes(m.kind)) signal(m.kind)
      return
    }
    // The phone reports the state of the silent capture.
    if (m?.type === 'sos' && typeof m.on === 'boolean') {
      intent.phone(m.on, typeof m.pictures === 'number' ? m.pictures : 0, performance.now())
      tick()
      return
    }
    // The state of the wearer, from the Muse bridge.
    const muse = toMuseMsg(m)
    if (muse) {
      policy.muse(muse, performance.now())
      tick()
      return
    }
    const f = toSenseFrame(m)
    if (!f) return
    // Phone app and plugin run on the same phone, so the clocks agree.
    lag = Math.max(0, Date.now() - f.t)
    frameAt = performance.now()
    policy.push(f, frameAt)
    if (policy.mode === 'track') showFrames(toFrames(f.objects))
    $('src').textContent = `${f.src}${f.fps != null ? `, ${Math.round(f.fps)} Hz` : ''}`
    tick()
  },
  state(open) {
    linkOpen = open
    $('link').textContent = open ? 'Connected' : 'Not connected'
    $('link').dataset.ok = String(open)
    if (open) {
      lastEcho = '' // send the current HUD state again after a reconnect
      tick()
    }
  },
})

// Long press on a temple: the phone reads the sign that its camera points at.
// The phone uses the camera image for 1 second, and sends the text back.
function readSign(): void {
  policy.show('◉ CAMERA: reading', 2, performance.now())
  feed.send({ type: 'read' })
  tick()
}

// A deliberate signal: from the headband, or from a touch on a temple when
// the headband has no good signal.
function signal(s: Signal): void {
  const now = performance.now()
  for (const a of intent.signal(s, now, policy.paused(now))) {
    if (a.do === 'sos') feed.send({ type: 'sos', want: a.want, by: a.by })
    else readSign()
  }
  tick()
}

// A tap is the answer "yes" while the glasses ask. If not, it is the next mode.
function tap(): void {
  if (intent.promptOpen(performance.now())) signal('tap')
  else toggleMode()
}

// Test cue: left, right, done. A redraw at each change, not only on the timer.
function showTest(): void {
  policy.test(performance.now())
  for (const ms of [0, LIMITS.testSideMs, 2 * LIMITS.testSideMs, LIMITS.testMs]) setTimeout(tick, ms + 10)
}

$('test').addEventListener('click', () => {
  showTest()
  feed.send({ type: 'test' }) // the phone plays the left ear and the right ear
})
$('toggle').addEventListener('click', tap)
$('read').addEventListener('click', readSign)
$('sos').addEventListener('click', () => signal('swipe'))
setInterval(tick, 250) // finds a lost sensor when no frames arrive
// In picture mode, ask the phone for pictures. The phone stops by itself
// 3 seconds after the last request.
setInterval(() => {
  if (policy.mode === 'view') feed.send({ type: 'view' })
}, 1000)
tick()

// In a normal browser there is no bridge. The page then works as a preview.
function bridgeOrNull(ms: number): Promise<EvenAppBridge | null> {
  return Promise.race([waitForEvenAppBridge(), new Promise<null>((r) => setTimeout(() => r(null), ms))])
}

const bridge = await bridgeOrNull(6000)
if (!bridge) {
  $('glasses').textContent = 'No Even Hub bridge: preview only'
} else {
  hud = new Hud(bridge)
  const result = await hud.create()
  if (result !== 0) {
    // 1 invalid parameters, 2 oversize, 3 out of memory
    $('glasses').textContent = `Glasses page failed (code ${result})`
    console.error('createStartUpPageContainer failed:', result)
  } else {
    $('glasses').textContent = 'Glasses page ready'
    console.log('viron: app ready', linkOpen ? '(feed connected)' : '(feed not connected)')
  }
  tick()

  bridge.onEvenHubEvent((event) => {
    if (event.audioEvent) return
    console.debug('viron: event', JSON.stringify(event))
    // A tap arrives as a text event of the container that captures events, or
    // as a system event that names its source (temple or ring). A click has
    // event type 0, which the SDK reports as undefined.
    const text = event.textEvent
    const sys = event.sysEvent
    let type: OsEventTypeList | undefined
    if (text) type = text.eventType ?? OsEventTypeList.CLICK_EVENT
    else if (sys && !sys.imuData) type = sys.eventType ?? (sys.eventSource != null ? OsEventTypeList.CLICK_EVENT : undefined)
    if (type === OsEventTypeList.CLICK_EVENT) tap()
    // A swipe on a temple: the touch that opens the silent SOS question.
    else if (type === OsEventTypeList.SCROLL_TOP_EVENT || type === OsEventTypeList.SCROLL_BOTTOM_EVENT) signal('swipe')
    else if (type === OsEventTypeList.LONG_PRESS_EVENT) readSign()
    // Mode 1 shows the system exit dialog. The root page must use it.
    else if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) void bridge.shutDownPageContainer(1)
  })
}
