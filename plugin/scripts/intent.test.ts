// Unit test for the silent SOS question and the blink trigger. Run: npm test

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Intent, TIMES } from '../src/intent.ts'
import { Policy } from '../src/policy.ts'
import { toMuseMsg, type SenseFrame } from '../src/types.ts'

const frame = (moved: number | null): SenseFrame => ({
  type: 'sense', t: 0, src: 'test', range: 5, ahead: null, left: null, right: null,
  drop: null, step: null, people: [], objects: [], fps: 10, track: 'normal', moved,
})

test('one signal alone starts nothing', () => {
  for (const s of ['nod', 'shake', 'tap', 'clench2', 'swipe'] as const) {
    const i = new Intent()
    assert.deepEqual(i.signal(s, 0, true), [])
    assert.equal(i.sos, false)
  }
})

test('2 clenches ask, a nod starts the capture, and the phone must confirm', () => {
  const i = new Intent()
  i.signal('clench2', 0, false)
  assert.equal(i.text(100), 'SOS?  nod or clench = yes')
  assert.deepEqual(i.signal('nod', 1500, false), [{ do: 'sos', want: true, by: 'clench2+nod' }])
  assert.equal(i.text(1600), 'SOS ...')
  assert.equal(i.sos, false) // not on until the phone says so
  i.phone(true, 0, 1700)
  assert.equal(i.text(1800), '● SOS on')
  assert.equal(i.text(1700 + TIMES.flashMs + 1), '')
  assert.equal(i.status(9000), 'On, 0 pictures')
})

test('a second pair of clenches, and a tap, are also the answer yes', () => {
  for (const yes of ['clench2', 'tap'] as const) {
    const i = new Intent()
    i.signal('swipe', 0, false)
    assert.deepEqual(i.signal(yes, 2000, false), [{ do: 'sos', want: true, by: `swipe+${yes}` }])
  }
})

test('no answer, a shake and a swipe are the answer no', () => {
  const late = new Intent()
  late.signal('clench2', 0, false)
  assert.equal(late.text(TIMES.promptMs + 1), '')
  assert.deepEqual(late.signal('nod', TIMES.promptMs + 2, false), [])
  for (const no of ['shake', 'swipe'] as const) {
    const i = new Intent()
    i.signal('clench2', 0, false)
    assert.deepEqual(i.signal(no, 1000, false), [])
    assert.equal(i.text(1100), 'Cancelled')
    assert.deepEqual(i.signal('nod', 1200, false), [])
    assert.equal(i.text(3200), '')
  }
})

test('no phone: the glasses say so, and show no capture', () => {
  const i = new Intent()
  i.signal('clench2', 0, false)
  i.signal('nod', 1000, false)
  assert.equal(i.text(1000 + TIMES.ackMs + 1), 'SOS: no answer from the phone')
  assert.equal(i.sos, false)
  assert.equal(i.text(1000 + TIMES.ackMs + 4100), '')
})

test('the same signals stop a capture', () => {
  const i = new Intent()
  i.phone(true, 3, 0)
  i.signal('clench2', 5000, false)
  assert.equal(i.text(5100), 'Stop SOS?  nod or clench = yes')
  assert.deepEqual(i.signal('nod', 6000, false), [{ do: 'sos', want: false, by: 'clench2+nod' }])
  i.phone(false, 3, 6100)
  assert.equal(i.text(6200), 'SOS off')
  assert.equal(i.text(6200 + TIMES.flashMs), '')
})

test('a capture that the phone started shows on the glasses', () => {
  const i = new Intent()
  i.phone(true, 0, 0)
  assert.equal(i.text(100), '● SOS on')
  i.phone(true, 4, 3000) // the phone repeats the state
  assert.equal(i.text(TIMES.flashMs + 500), '')
  assert.equal(i.sos, true)
})

test('2 blinks read a sign only while the wearer stands still', () => {
  const i = new Intent()
  assert.deepEqual(i.signal('blink2', 0, true), [{ do: 'read' }])
  assert.deepEqual(i.signal('blink2', 0, false), [])
  i.signal('clench2', 100, true)
  assert.deepEqual(i.signal('blink2', 200, true), []) // not while the glasses ask
  const p = new Policy()
  assert.equal(p.paused(0), false) // no phone: not known
  p.push(frame(0.1), 0)
  assert.equal(p.paused(100), true)
  p.push(frame(0.9), 200)
  assert.equal(p.paused(300), false)
  p.push(frame(null), 400)
  assert.equal(p.paused(500), false)
})

test('the answer takes the bottom line of the glasses in all modes', () => {
  const p = new Policy()
  p.push(frame(0), 0)
  p.overlay = 'SOS?  nod or clench = yes'
  for (const mode of ['quiet', 'live', 'track', 'view'] as const) {
    p.mode = mode
    assert.equal(p.render(100).foot, 'SOS?  nod or clench = yes')
  }
  p.overlay = ''
  p.mode = 'quiet'
  assert.equal(p.render(100).foot, '')
  // While a capture is on, a mark stays, and other text still shows.
  p.mark = '●'
  assert.equal(p.render(100).foot, '● REC')
  p.show('EXIT 4', 8, 100)
  assert.equal(p.render(200).foot, '● EXIT 4')
})

test('test cue: left side, right side, done, with the wearer line', () => {
  const p = new Policy()
  assert.equal(p.wearer(0), 'No phone | No Muse')
  p.test(1000)
  assert.deepEqual(p.render(1100), { left: '◀ TEST', mid: 'TEST CUE\nleft ear', right: '', foot: 'No phone | No Muse', level: 1 })
  p.push(frame(0), 1200)
  p.muse(toMuseMsg({ type: 'muse', state: 'settling', contact: [1, 1, 2, 1] })!, 1200)
  const right = p.render(1900)
  assert.equal(right.right, 'TEST ▶')
  assert.equal(right.left, '')
  assert.equal(right.foot, 'Phone live | Muse on head')
  p.push(frame(0), 3000)
  p.muse(toMuseMsg({ type: 'muse', state: 'no_claim', reason: 'headband not on scalp', contact: [4, 4, 4, 4] })!, 3000)
  assert.equal(p.render(3100).mid, 'TEST CUE\ndone')
  assert.equal(p.render(3100).foot, 'Phone live | Muse off head')
  // After 4 seconds the display is as before, and a question still wins.
  p.push(frame(0), 5000)
  assert.equal(p.render(5100).mid, '')
  p.test(6000)
  p.overlay = 'SOS?  nod or clench = yes'
  assert.equal(p.render(6100).foot, 'SOS?  nod or clench = yes')
})
