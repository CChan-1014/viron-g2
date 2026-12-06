// Unit test for the display policy. Run: npm test

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toFrames } from '../src/frames.ts'
import { Policy } from '../src/policy.ts'
import { scenario, SCENARIO_SECONDS } from '../src/scenario.ts'
import type { HudState, SenseFrame } from '../src/types.ts'

const frame = (t: number, r: Partial<SenseFrame>): SenseFrame => ({
  type: 'sense', t, src: 'test', range: 5, ahead: null, left: null, right: null,
  drop: null, step: null, people: [], objects: [], fps: 10, track: 'normal', ...r,
})

// Plays the scripted walk at 10 frames a second on a simulated clock.
function play(mode: 'quiet' | 'live'): { at: number; hud: HudState }[] {
  const p = new Policy()
  p.mode = mode
  const out: { at: number; hud: HudState }[] = []
  for (let ms = 0; ms < SCENARIO_SECONDS * 1000; ms += 100) {
    const r = scenario(ms / 1000)
    if (r) p.push(frame(ms, r), ms)
    out.push({ at: ms / 1000, hud: p.render(ms) })
  }
  return out
}

const first = (run: { at: number; hud: HudState }[], text: string) => run.find((x) => x.hud.mid.startsWith(text))?.at

test('quiet mode shows nothing on clear pavement', () => {
  const run = play('quiet')
  for (const x of run.filter((x) => x.at > 0.5 && x.at < 4)) {
    assert.deepEqual([x.hud.left, x.hud.mid, x.hud.right, x.hud.foot], ['', '', '', ''], `at ${x.at} s`)
  }
})

test('hazards show in the order of the walk', () => {
  const run = play('quiet')
  const side = run.find((x) => x.hud.right.includes('▶'))?.at
  const person = first(run, '● PERSON')
  const stop = first(run, '■ STOP')
  const drop = first(run, '▼ DROP')
  const step = first(run, '▲ STEP UP')
  const lost = first(run, 'NO SENSOR')
  for (const [name, at] of Object.entries({ side, person, stop, drop, step, lost })) {
    assert.ok(at != null, `${name} did not show`)
  }
  assert.ok(side! < person! && person! < stop! && stop! < drop! && drop! < step! && step! < lost!)
  assert.ok(lost! >= 41.5 && lost! <= 41.8, `sensor loss shown at ${lost} s`)
})

test('a near drop is level 2, a far drop is level 1', () => {
  const run = play('quiet')
  const drops = run.filter((x) => x.hud.mid.startsWith('▼ DROP'))
  assert.equal(drops[0].hud.level, 1)
  assert.equal(drops[drops.length - 1].hud.level, 2)
})

test('a far drop does not hide a near obstacle', () => {
  const p = new Policy()
  for (let ms = 0; ms <= 500; ms += 100) p.push(frame(ms, { drop: 2.8, ahead: 0.6 }), ms)
  const hud = p.render(500)
  assert.ok(hud.mid.startsWith('■ STOP'), `showed ${JSON.stringify(hud.mid)}`)
  assert.equal(hud.level, 2)
  // A near drop and a nearer obstacle: both act now, the nearer one shows.
  const q = new Policy()
  for (let ms = 0; ms <= 500; ms += 100) q.push(frame(ms, { drop: 1.2, ahead: 2.0 }), ms)
  assert.ok(q.render(500).mid.startsWith('▼ DROP'))
})

test('blocked path suggests the side with more room', () => {
  const run = play('quiet')
  const blocked = run.find((x) => x.hud.mid.startsWith('● PERSON'))!
  assert.equal(blocked.hud.foot, 'More room on the right') // left is 1.2 m, right is clear
})

test('one noisy frame does not show a hazard', () => {
  const p = new Policy()
  for (let i = 0; i < 20; i++) p.push(frame(i * 100, { ahead: i === 10 ? 0.6 : null }), i * 100)
  assert.equal(p.render(2000).mid, '')
})

test('live mode shows distances all the time', () => {
  const run = play('live')
  const x = run.find((x) => x.at === 2)!
  assert.equal(x.hud.mid, 'clear')
  assert.equal(x.hud.left, '◀ clear')
})

test('picture mode names the thing in view, and a hazard comes first', () => {
  const p = new Policy()
  p.mode = 'view'
  const chair = { id: 1, name: 'Chair', d: 1.84, x: 0.3, y: 0.4, w: 0.3, h: 0.3 }
  p.push(frame(0, { objects: [chair] }), 0)
  assert.equal(p.render(0).mid, 'Chair 1.8 m')
  for (let ms = 100; ms <= 500; ms += 100) p.push(frame(ms, { ahead: 0.8, objects: [{ ...chair, d: 0.8 }] }), ms)
  assert.ok(p.render(500).mid.startsWith('■ STOP'))
  p.mode = 'quiet'
  for (let ms = 600; ms <= 1500; ms += 100) p.push(frame(ms, { objects: [chair] }), ms)
  assert.equal(p.render(1500).mid, '', 'quiet mode does not name things')
})

test('frames mode puts a frame on the canvas for each thing in the band', () => {
  const frames = toFrames([
    { id: 2, name: 'Chair', d: 1.84, x: 0.25, y: 0.4, w: 0.5, h: 0.15 },
    { id: 1, name: 'Bottle', d: null, x: 0.9, y: 0.48, w: 0.05, h: 0.04 }, // small: grows for the label
    { id: 3, name: 'Lamp', d: 2, x: 0.4, y: 0.05, w: 0.2, h: 0.2 }, // above the band: no frame
  ])
  assert.deepEqual(frames.map((f) => f.id), [1, 2])
  assert.deepEqual(frames[1], { id: 2, x: 144, y: 68, w: 288, h: 116, label: 'Chair\n1.8 m' })
  assert.equal(frames[0].label, 'Bottle')
  assert.ok(frames[0].w >= 132 && frames[0].x + frames[0].w <= 576 && frames[0].h >= 64)
})

test('quiet mode shows no hazard text if the phone gives the hazard to the body', () => {
  const p = new Policy()
  for (let ms = 0; ms < 1000; ms += 100) p.push(frame(ms, { ahead: 0.8, left: 1.0, eyes: false }), ms)
  assert.deepEqual(p.render(1000), { left: '', mid: '', right: '', foot: '', level: 0 })
  // With no vibration and no sound on the phone, the glasses show it.
  for (let ms = 1000; ms < 2000; ms += 100) p.push(frame(ms, { ahead: 0.8, left: 1.0, eyes: true }), ms)
  assert.match(p.render(2000).mid, /STOP/)
  // Live mode is for tests: it shows all.
  p.mode = 'live'
  for (let ms = 2000; ms < 3000; ms += 100) p.push(frame(ms, { ahead: 0.8, eyes: false }), ms)
  assert.match(p.render(3000).mid, /STOP/)
})

test('a note shows at the bottom edge for its time, and a long note is cut', () => {
  const p = new Policy()
  for (let ms = 0; ms < 500; ms += 100) p.push(frame(ms, {}), ms)
  p.show('Line 1 delayed 4 mins', 8, 500)
  assert.equal(p.render(600).foot, 'Line 1 delayed 4 mins')
  assert.equal(p.render(600).mid, '')
  for (let ms = 600; ms < 9000; ms += 100) p.push(frame(ms, {}), ms)
  assert.equal(p.render(8600).foot, '')
  p.show('x'.repeat(100), 8, 9000)
  assert.equal(p.render(9100).foot.length, 44)
  // A blocked path uses the bottom line first.
  const q = new Policy()
  q.show('Note', 8, 0)
  for (let ms = 0; ms < 1000; ms += 100) q.push(frame(ms, { ahead: 0.8, left: 0.8 }), ms)
  assert.equal(q.render(1000).foot, 'More room on the right')
})
