// Unit test for the Muse bridge logic, on a simulated clock. Run: npm test

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Policy } from '../src/policy.ts'
import { toMuseMsg, type MuseMsg, type SenseFrame } from '../src/types.ts'
import { bandPowers, MuseBrain } from './brain.ts'
import { FakeSignal } from './fake.ts'
import { decodeOsc, encodeOsc } from './osc.ts'

interface Run {
  from?: number // seconds
  rate?: number
  period?: number
  contact?: number[] | null // null: no contact messages
  extra?: (t: number) => number // added to all electrodes, microvolts
}

// Plays the made-up headband into the brain. Returns the message at each
// half second, with the state of the made-up wearer.
function play(brain: MuseBrain, seconds: number, r: Run = {}): { t: number; busy: boolean; m: MuseMsg }[] {
  const { from = 0, rate = 256, period = 10, contact = [1, 1, 1, 1], extra = () => 0 } = r
  const signal = new FakeSignal()
  const out: { t: number; busy: boolean; m: MuseMsg }[] = []
  const half = rate / 2
  for (let i = 0; i < seconds * rate; i++) {
    const t = from + i / rate
    const busy = Math.floor(t / period) % 2 === 1
    if (i % half === 0 && contact) brain.horseshoe(contact, t * 1000)
    brain.eeg(signal.eeg(t, busy).map((v) => v + extra(t)), t * 1000)
    if (i % half === half - 1) out.push({ t, busy, m: brain.message(t * 1000, t * 1000) })
  }
  return out
}

const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length

test('OSC: a message goes through encode and decode', () => {
  const [m] = decodeOsc(encodeOsc('/muse/eeg', [812.5, 790.25, 801, 799.5]))
  assert.equal(m.address, '/muse/eeg')
  assert.deepEqual(m.args, [812.5, 790.25, 801, 799.5])
  assert.deepEqual(decodeOsc(encodeOsc('/muse/elements/horseshoe', [1, 2, 4, 1], 'i'))[0].args, [1, 2, 4, 1])
})

test('OSC: a bundle gives all its messages, and noise gives none', () => {
  const a = encodeOsc('/muse/acc', [0, 0, 1])
  const b = encodeOsc('/muse/elements/horseshoe', [1, 1, 1, 1], 'i')
  const bundle = new Uint8Array(16 + 4 + a.length + 4 + b.length)
  bundle.set(new TextEncoder().encode('#bundle'))
  const view = new DataView(bundle.buffer)
  view.setInt32(16, a.length)
  bundle.set(a, 20)
  view.setInt32(20 + a.length, b.length)
  bundle.set(b, 24 + a.length)
  assert.deepEqual(decodeOsc(bundle).map((m) => m.address), ['/muse/acc', '/muse/elements/horseshoe'])
  assert.deepEqual(decodeOsc(new Uint8Array([1, 2, 3, 4, 5])), [])
})

test('band powers: a 10 Hz wave is alpha, a 20 Hz wave is beta', () => {
  const wave = (hz: number) => Array.from({ length: 512 }, (_, i) => 800 + 10 * Math.sin((2 * Math.PI * hz * i) / 256))
  const a = bandPowers(wave(10), 256)
  const b = bandPowers(wave(20), 256)
  assert.ok(a.alpha > 100 * (a.theta + a.beta + (a.gamma ?? 0)))
  assert.ok(b.beta > 100 * (b.theta + b.alpha + (b.gamma ?? 0)))
  assert.equal(bandPowers(wave(10).slice(0, 128), 64).gamma, null)
})

for (const rate of [256, 64]) {
  test(`${rate} samples a second: settles, then the level follows the signal`, () => {
    const run = play(new MuseBrain(), 90, { rate })
    assert.equal(run[0].m.state, 'settling')
    const firstOk = run.find((x) => x.m.state === 'ok')
    // 2 s to find the rate, 2 s for the first window, 30 s to settle.
    assert.ok(firstOk && firstOk.t > 30 && firstOk.t < 36, `first level at ${firstOk?.t} s`)
    assert.equal(firstOk.m.rate, rate)
    // Skip 3 s after each change: the window and the smoothing need them.
    const settled = run.filter((x) => x.m.state === 'ok' && x.t % 10 > 3)
    const busy = mean(settled.filter((x) => x.busy).map((x) => x.m.level!))
    const calm = mean(settled.filter((x) => !x.busy).map((x) => x.m.level!))
    assert.ok(busy > 0.8 && calm < 0.2, `busy ${busy.toFixed(2)}, calm ${calm.toFixed(2)}`)
  })
}

test('bad contact gives no claim and no number', () => {
  const run = play(new MuseBrain(), 40, { contact: [4, 4, 2, 1] })
  for (const { m } of run) {
    assert.equal(m.state, 'no_claim')
    assert.equal(m.reason, 'poor contact: TP9, AF7')
    assert.equal(m.level, null)
    assert.equal(m.index, null)
  }
  assert.equal(play(new MuseBrain(), 5, { contact: [4, 4, 4, 4] }).at(-1)!.m.reason, 'headband not on scalp')
  assert.equal(play(new MuseBrain(), 5, { contact: [2, 2, 2, 1] }).at(-1)!.m.reason, 'contact too weak (1/4 good)')
})

test('no contact messages give no claim', () => {
  const brain = new MuseBrain()
  assert.equal(brain.message(0, 0).reason, 'waiting for MuseLog')
  assert.equal(play(brain, 10, { contact: null }).at(-1)!.m.reason, 'no contact data yet')
})

test('contact that goes bad does not change the session range', () => {
  const brain = new MuseBrain()
  play(brain, 40)
  const before = brain.usable
  const bad = play(brain, 20, { from: 40, contact: [4, 4, 4, 1] })
  assert.equal(brain.usable, before)
  assert.ok(bad.slice(1).every((x) => x.m.state === 'no_claim'))
  const back = play(brain, 10, { from: 60 })
  assert.equal(back.at(-1)!.m.state, 'ok')
})

test('a stream that stops gives no claim', () => {
  const brain = new MuseBrain()
  play(brain, 40)
  assert.equal(brain.message(40_000 + 1000, 0).state, 'ok')
  const m = brain.message(40_000 + 2500, 0)
  assert.equal(m.state, 'no_claim')
  assert.equal(m.reason, 'no data from MuseLog')
  assert.equal(m.contact, null)
})

test('a swing too large for EEG gives no claim', () => {
  const brain = new MuseBrain()
  play(brain, 40)
  // Jaw clench or a loose electrode: 600 microvolts at 25 Hz on all electrodes.
  const loud = play(brain, 10, { from: 40, extra: (t) => 300 * Math.sin(2 * Math.PI * 25 * t) })
  assert.equal(loud.at(-1)!.m.state, 'no_claim')
  assert.equal(loud.at(-1)!.m.reason, 'signal too noisy')
  assert.equal(play(brain, 10, { from: 50 }).at(-1)!.m.state, 'ok')
})

test('feed message: a level without the state ok is dropped', () => {
  const m = toMuseMsg({ type: 'muse', state: 'no_claim', level: 0.7, reason: 'poor contact: TP9' })!
  assert.equal(m.level, null)
  assert.equal(toMuseMsg({ type: 'muse', state: 'ok' })!.state, 'no_claim')
  assert.equal(toMuseMsg({ type: 'muse', state: 'ok', level: 3 })!.level, 1)
  assert.equal(toMuseMsg({ type: 'sense' }), null)
})

test('glasses: live mode shows the headband state, quiet mode does not', () => {
  const frame: SenseFrame = {
    type: 'sense', t: 0, src: 'test', range: 5, ahead: null, left: null, right: null,
    drop: null, step: null, people: [], objects: [], fps: 10, track: 'normal',
  }
  const p = new Policy()
  p.push(frame, 0)
  assert.equal(p.museLong(0), 'none')
  p.muse(toMuseMsg({ type: 'muse', state: 'ok', level: 0.62, contact: [1, 1, 2, 1] })!, 0)
  assert.equal(p.render(100).foot, '')
  assert.equal(p.museLong(100), 'Arousal estimate 62% of the session range, contact 1 1 2 1')
  p.mode = 'live'
  assert.match(p.render(100).foot, /\| Muse 62%$/)
  p.muse(toMuseMsg({ type: 'muse', state: 'no_claim', reason: 'poor contact: TP9' })!, 200)
  assert.match(p.render(300).foot, /\| Muse no claim$/)
  assert.equal(p.museLong(300), 'No claim: poor contact: TP9')
  // No message for 3 seconds: the headband is gone.
  p.push(frame, 3300)
  assert.doesNotMatch(p.render(3300).foot, /Muse/)
  assert.equal(p.museLong(3300), 'none')
})
