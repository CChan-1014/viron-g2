// Unit test for the deliberate signals, on a simulated clock. Run: npm test

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MuseBrain } from './brain.ts'
import { FakeSignal, type FakeAct } from './fake.ts'
import { newest, replay } from './replay.ts'

// The made-up wearer does `acts` at the given seconds. Returns each gesture
// with the time at which the bridge found it.
function play(acts: [FakeAct, number][], seconds = 20, contact = [1, 1, 1, 1]): { kind: string; t: number }[] {
  const brain = new MuseBrain()
  const signal = new FakeSignal()
  for (const [kind, at] of acts) signal.add(kind, at)
  const found: { kind: string; t: number }[] = []
  let clock = 0
  brain.gestures.onGesture = (kind) => found.push({ kind, t: clock })
  for (let i = 0; i < seconds * 256; i++) {
    const t = i / 256
    clock = t
    if (i % 128 === 0) brain.horseshoe(contact, t * 1000)
    brain.eeg(signal.eeg(t, Math.floor(t / 10) % 2 === 1), t * 1000)
    if (i % 5 === 0) brain.acc(signal.acc(t), t * 1000) // 51 samples a second
  }
  return found
}
const kinds = (acts: [FakeAct, number][], seconds?: number, contact?: number[]) => play(acts, seconds, contact).map((g) => g.kind)

test('2 jaw clenches give one signal, in less than 2 seconds', () => {
  const found = play([['clench2', 8]])
  assert.deepEqual(found.map((g) => g.kind), ['clench2'])
  assert.ok(found[0].t - 8 < 2, `found after ${(found[0].t - 8).toFixed(2)} s`)
  // The same while the made-up EEG is in its busy state.
  assert.deepEqual(kinds([['clench2', 14]]), ['clench2'])
})

test('other jaw activity gives nothing', () => {
  assert.deepEqual(kinds([['clench', 8]]), [])
  assert.deepEqual(kinds([['clench3', 8]]), [])
  assert.deepEqual(kinds([['clenchLong', 8]]), [])
  assert.deepEqual(kinds([['talk', 8]]), [])
  // Two pairs with no quiet time between them.
  assert.deepEqual(kinds([['clench2', 8], ['clench2', 9.3]]), [])
})

test('2 jaw clenches give nothing if an ear electrode has bad contact', () => {
  assert.deepEqual(kinds([['clench2', 8]], 20, [4, 1, 1, 1]), [])
  assert.deepEqual(kinds([['clench2', 8]], 20, [1, 1, 1, 4]), [])
})

test('2 blinks give one signal; one blink and a look to a side give nothing', () => {
  assert.deepEqual(kinds([['blink2', 8]]), ['blink2'])
  assert.deepEqual(kinds([['blink', 8]]), [])
  assert.deepEqual(kinds([['look', 8]]), [])
  // The blink shows at the ear electrodes.
  assert.deepEqual(kinds([['blink2', 8]], 20, [4, 1, 1, 1]), [])
  // 3 blinks, one after the other.
  assert.deepEqual(kinds([['blink2', 8], ['blink', 8.56]]), [])
  // Natural blinks, 3 seconds apart.
  assert.deepEqual(kinds([['blink', 6], ['blink', 9], ['blink', 12]]), [])
})

test('a nod is a nod, and a shake is a shake', () => {
  assert.deepEqual(kinds([['nod', 8]]), ['nod'])
  assert.deepEqual(kinds([['shake', 8]]), ['shake'])
  assert.deepEqual(kinds([['nod', 8], ['shake', 12]]), ['nod', 'shake'])
})

test('a turn of the head has muscle signal, but it is not a jaw clench', () => {
  const noAcc = (acts: [FakeAct, number][]) => {
    const brain = new MuseBrain()
    const signal = new FakeSignal()
    for (const [kind, at] of acts) signal.add(kind, at)
    const found: string[] = []
    brain.gestures.onGesture = (kind) => found.push(kind)
    for (let i = 0; i < 20 * 256; i++) {
      if (i % 128 === 0) brain.horseshoe([1, 1, 1, 1], (i / 256) * 1000)
      brain.eeg(signal.eeg(i / 256, false), (i / 256) * 1000)
    }
    return found
  }
  // With no accelerometer data, as from MuseLog on 2026-12-09.
  assert.deepEqual(noAcc([['shake', 8]]), [])
  assert.deepEqual(noAcc([['clench2', 8]]), ['clench2'])
})

test('a head that stays down, and steps, give nothing', () => {
  assert.deepEqual(kinds([['lookDown', 8]]), [])
  assert.deepEqual(kinds([['walk', 8]]), [])
})

test('one minute with no deliberate signal gives nothing', () => {
  assert.deepEqual(kinds([], 60), [])
})

test('the signals do not mix: each gives only itself', () => {
  assert.deepEqual(kinds([['clench2', 6], ['blink2', 10], ['nod', 14], ['shake', 17]], 22), ['clench2', 'blink2', 'nod', 'shake'])
})

// The recordings of a real head are personal data and are not in Git, so
// this test runs only on the computer that has one.
const recording = newest()
test('the newest recording of a real head: clenches and blinks are found', { skip: recording ? false : 'no file in muse/recordings/' }, () => {
  const r = replay(recording!)
  const rate = (kind: string) => (r.trials[kind] ? r.trials[kind].hit / r.trials[kind].asked : 1)
  assert.ok(rate('clench2') >= 0.8, `clench2 ${JSON.stringify(r.trials.clench2)}`)
  assert.ok(rate('blink2') >= 0.6, `blink2 ${JSON.stringify(r.trials.blink2)}`)
  // A signal that the wearer made but that no prompt asked for is in this
  // list too, so the limit is not 0.
  assert.ok(r.falseAlarms.length <= 2, JSON.stringify(r.falseAlarms))
})
