// Link test with real sockets: made-up headband --> OSC over UDP --> Muse
// bridge --> feed relay --> a client that listens. Run: npm test
//
// The relay runs inside this test on a free port, so the test does not touch
// a dev server that is in use.

import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { attachRelay } from '../relay/relay.mjs'
import { startBridge } from './bridge.ts'
import { startFake } from './fake.ts'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('headband state goes from OSC to a feed client', { timeout: 40_000 }, async () => {
  const server = http.createServer()
  attachRelay(server)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const relay = `127.0.0.1:${server.address().port}`

  // A short settling time, so that the test does not take 30 seconds.
  const bridge = await startBridge({ oscPort: 0, relay, sendMs: 200, rules: { settleWindows: 6 } })
  const seen = []
  const gestures = []
  const ws = new WebSocket(`ws://${relay}/feed?role=display`)
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data))
    if (m.type === 'muse') seen.push(m)
    if (m.type === 'gesture') gestures.push(m.kind)
  }
  await new Promise((r) => (ws.onopen = r))
  const until = async (what, ok, ms) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (seen.length && ok(seen.at(-1))) return seen.at(-1)
      await sleep(100)
    }
    assert.fail(`${what}: last message ${JSON.stringify(seen.at(-1))}`)
  }

  try {
    await until('before the headband', (m) => m.reason === 'waiting for MuseLog', 3000)

    const fake = startFake({ port: bridge.oscPort, period: 2 })
    const ok = await until('level', (m) => m.state === 'ok', 15_000)
    assert.ok(ok.level >= 0 && ok.level <= 1)
    assert.deepEqual(ok.contact, [1, 1, 1, 1])
    assert.ok(ok.rate > 200 && ok.rate < 300, `rate ${ok.rate}`)
    assert.ok(Math.abs(Date.now() - ok.t) < 2000)

    // A deliberate signal goes through as its own message.
    fake.act('clench2')
    for (let waited = 0; waited < 4000 && !gestures.length; waited += 100) await sleep(100)
    assert.deepEqual(gestures, ['clench2'])
    fake.act('nod')
    for (let waited = 0; waited < 4000 && gestures.length < 2; waited += 100) await sleep(100)
    assert.deepEqual(gestures, ['clench2', 'nod'])

    fake.contact = [4, 4, 4, 4]
    const off = await until('headband off', (m) => m.state === 'no_claim', 3000)
    assert.equal(off.reason, 'headband not on scalp')
    assert.equal(off.level, null)

    fake.close()
    await until('stream stopped', (m) => m.reason === 'no data from MuseLog', 5000)
  } finally {
    ws.close()
    await bridge.close()
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
})
