// Viron on Meta Quest 3: the headset is the sensor and the display.
//
//   Quest 3 depth --> zones --> HUD in the headset (passthrough)
//                          \--> sound and controller vibration
//                          \--> feed relay --> Even G2 glasses (optional)
//
// The headset sends the same `sense` frames as the iPhone app, so the glasses
// plugin works with it unchanged.
//
// In the headset: trigger or pinch = next display mode (Quiet, Live).
// Press the Meta button to leave.

import { feedUrl, openFeed } from '../feed.ts'
import { Policy } from '../policy.ts'
import { HazardAlert, MotionTracker, SAMPLE_PULSES, type AlertMode, type Pulse } from '../sense/alerts.ts'
import { DepthAnalyzer } from '../sense/depth.ts'
import { toShowMsg, type HudState, type SenseFrame } from '../types.ts'
import { HudPanel } from './hud-gl.ts'
import { DepthReader } from './xr-depth.ts'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const round = (v: number | null): number | null => (v == null ? null : Math.round(v * 100) / 100)

const SENSE_MS = 100 // 10 sensor frames a second, as the iPhone app

// --- State -----------------------------------------------------------------

const analyzer = new DepthAnalyzer()
const alerts = new HazardAlert()
const motion = new MotionTracker()
const policy = new Policy() // what the headset shows
let session: XRSession | null = null
let lastSense = 0
let senseTimes: number[] = []
let lastFrame: SenseFrame | null = null
let depthState = 'not started'

const settings = {
  sound: load('sound', true),
  haptics: load('haptics', true),
  feed: load('feed', true),
  mode: load<AlertMode>('alertMode', 'critical'),
}
alerts.mode = settings.mode

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`viron.${key}`)
    return v == null ? fallback : (JSON.parse(v) as T)
  } catch {
    return fallback
  }
}
function save(key: string, v: unknown): void {
  localStorage.setItem(`viron.${key}`, JSON.stringify(v))
}

// --- Feed ------------------------------------------------------------------

const url = feedUrl('sensor')
$('feed').textContent = url
const feed = openFeed(url, {
  message(m) {
    // A note that waited for a pause, or other text for the bottom line.
    const shown = toShowMsg(m)
    if (shown) policy.show(shown.text, shown.seconds, performance.now())
    // A long press on the glasses asks for a sign. Not on the Quest yet.
    if (m?.type === 'read') policy.show('Read sign: not on the Quest yet', 3, performance.now())
  },
  state(open) {
    $('link').textContent = open ? 'Connected to the relay' : 'Not connected to the relay'
    $('link').dataset.ok = String(open)
  },
})

// --- Sound and vibration -----------------------------------------------------

let audio: AudioContext | null = null

function play(p: Pulse): void {
  if (settings.sound && audio) {
    const panner = new StereoPannerNode(audio, { pan: p.pan })
    panner.connect(audio.destination)
    let t = audio.currentTime + 0.01
    for (const tone of p.tones) {
      const osc = new OscillatorNode(audio, { type: 'sine', frequency: tone.hz })
      const gain = new GainNode(audio, { gain: 0 })
      const loud = 0.25 * p.strength
      gain.gain.setValueAtTime(0, t)
      gain.gain.linearRampToValueAtTime(loud, t + 0.008)
      gain.gain.setValueAtTime(loud, t + tone.seconds - 0.015)
      gain.gain.linearRampToValueAtTime(0, t + tone.seconds)
      osc.connect(gain).connect(panner)
      osc.start(t)
      osc.stop(t + tone.seconds + 0.01)
      t += tone.seconds + 0.02
    }
  }
  if (settings.haptics && session && p.taps > 0) {
    for (const source of session.inputSources) {
      // A controller in the hand on the side of the hazard, or both.
      if (p.pan < -0.3 && source.handedness === 'right') continue
      if (p.pan > 0.3 && source.handedness === 'left') continue
      const actuator = (source.gamepad as (Gamepad & { hapticActuators?: { pulse(v: number, ms: number): Promise<boolean> }[] }) | undefined)
        ?.hapticActuators?.[0]
      if (!actuator) continue
      for (let k = 0; k < p.taps; k++) setTimeout(() => void actuator.pulse(p.strength, p.level === 2 ? 120 : 70), k * 150)
    }
  }
}

// --- One sensor frame -------------------------------------------------------

function sense(frame: XRFrame, pose: XRViewerPose, reader: DepthReader, now: number): void {
  const view = pose.views[0]
  const depth = reader.read(frame, view)
  if (!depth) {
    depthState = reader.usage === 'none' ? 'no depth sensing in this browser or headset' : 'waiting for depth'
    return
  }
  depthState = `${reader.usage}, ${reader.format}${reader.flipped == null ? ', finding direction' : ''}`
  const zones = analyzer.analyze(depth.points, depth.count, depth.cam, depth.look)
  const p = pose.transform.position
  const moved = pose.emulatedPosition ? null : motion.feed(p.x, p.z, now / 1000)

  senseTimes.push(now)
  senseTimes = senseTimes.filter((t) => now - t < 1000)
  const f: SenseFrame = {
    type: 'sense',
    t: Date.now(),
    src: 'quest3-depth',
    range: analyzer.settings.maxRange,
    ahead: round(zones.ahead),
    left: round(zones.left),
    right: round(zones.right),
    drop: round(zones.drop),
    step: round(zones.step),
    people: [],
    objects: [],
    fps: senseTimes.length,
    track: pose.emulatedPosition ? 'limited' : zones.floorLocked ? 'normal' : 'nofloor',
    moved: round(moved),
  }

  const pulse = alerts.feed(f, now / 1000)
  // The glasses show hazard text only if no sound and no vibration can give
  // it, and only for a hazard that needs an alert (the iPhone rule).
  const bodyOn = settings.sound || settings.haptics
  f.eyes = !alerts.filtered && !bodyOn
  if (pulse) play(pulse)
  if (settings.feed) feed.send(f)

  // The headset display shows all hazards in quiet mode: the panel is the
  // display of this device, so `eyes` does not apply to it.
  policy.push({ ...f, eyes: null }, now)
  lastFrame = f
}

// --- WebXR session -----------------------------------------------------------

async function start(): Promise<void> {
  if (!navigator.xr) {
    $('status').textContent = 'No WebXR here. Open this page in the Meta Quest browser.'
    return
  }
  audio ??= new AudioContext()
  void audio.resume()
  const init = {
    requiredFeatures: ['local-floor'],
    optionalFeatures: ['depth-sensing', 'hand-tracking'],
    depthSensing: {
      usagePreference: ['cpu-optimized', 'gpu-optimized'],
      dataFormatPreference: ['luminance-alpha', 'float32', 'unsigned-short'],
    },
  } as XRSessionInit
  try {
    session = await navigator.xr.requestSession('immersive-ar', init)
  } catch (err) {
    $('status').textContent = `Could not start: ${(err as Error).message}`
    return
  }
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', { xrCompatible: true, alpha: true, antialias: true })!
  const layer = new XRWebGLLayer(session, gl, { alpha: true })
  await session.updateRenderState({ baseLayer: layer })
  const space = await session.requestReferenceSpace('local-floor')
  // In a 'local-floor' space the floor is at y = 0. The analyzer still
  // follows it and searches again after a step.
  analyzer.seedFloor(0)
  alerts.reset()
  motion.reset()
  const reader = new DepthReader(gl, session)
  const panel = new HudPanel(gl)
  $('preview').replaceChildren(panel.preview)

  session.addEventListener('select', () => {
    policy.mode = policy.mode === 'quiet' ? 'live' : 'quiet'
    $('mode').textContent = policy.mode === 'quiet' ? 'Quiet' : 'Live'
  })
  session.addEventListener('end', () => {
    session = null
    depthState = 'stopped'
    $('enter').textContent = 'Enter AR'
    $('status').textContent = 'Stopped'
  })
  $('enter').textContent = 'Exit AR'

  const onFrame = (_t: number, frame: XRFrame) => {
    const s = frame.session
    s.requestAnimationFrame(onFrame)
    const pose = frame.getViewerPose(space)
    const now = performance.now()
    if (pose && now - lastSense >= SENSE_MS - 5) {
      lastSense = now
      sense(frame, pose, reader, now)
    }
    const hud: HudState = policy.render(now)
    panel.set(hud)
    gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    if (pose) panel.draw(pose, layer)
  }
  session.requestAnimationFrame(onFrame)
}

// --- Page --------------------------------------------------------------------

function bindToggle(id: string, key: 'sound' | 'haptics' | 'feed'): void {
  const el = $<HTMLButtonElement>(id)
  const show = () => el.setAttribute('aria-pressed', String(settings[key]))
  show()
  el.addEventListener('click', () => {
    settings[key] = !settings[key]
    save(key, settings[key])
    show()
  })
}
bindToggle('sound', 'sound')
bindToggle('haptics', 'haptics')
bindToggle('send', 'feed')

const modeSelect = $<HTMLSelectElement>('alert-mode')
modeSelect.value = settings.mode
modeSelect.addEventListener('change', () => {
  settings.mode = modeSelect.value as AlertMode
  alerts.mode = settings.mode
  save('alertMode', settings.mode)
})

let sample = 0
$('test').addEventListener('click', () => {
  audio ??= new AudioContext()
  void audio.resume()
  play(SAMPLE_PULSES[sample++ % SAMPLE_PULSES.length])
})

$('enter').addEventListener('click', () => {
  if (session) void session.end()
  else void start()
})

void navigator.xr?.isSessionSupported('immersive-ar').then((ok) => {
  $('status').textContent = ok ? 'Ready. Put on the headset and select Enter AR.' : 'This browser has no immersive AR. Use the Meta Quest browser.'
  $<HTMLButtonElement>('enter').disabled = !ok
})
if (!navigator.xr) {
  $('status').textContent = window.isSecureContext
    ? 'No WebXR here. Open this page in the Meta Quest browser.'
    : 'WebXR needs a secure page: open it as http://localhost:5173/quest.html (see the README: adb reverse).'
  $<HTMLButtonElement>('enter').disabled = true
}

setInterval(() => {
  const f = lastFrame
  const fmt = (v: number | null | undefined) => (v == null ? '-' : `${v.toFixed(2)} m`)
  $('depth').textContent = `Depth: ${depthState}`
  $('zones').textContent = f
    ? `ahead ${fmt(f.ahead)}  left ${fmt(f.left)}  right ${fmt(f.right)}  drop ${fmt(f.drop)}  step ${fmt(f.step)}  moved ${fmt(f.moved)}  ${f.fps} Hz  ${f.track}`
    : 'No sensor frame yet'
  $('alert').textContent = alerts.text || 'No hazard'
}, 250)
