// Records the real signals of one wearer, with prompts, so that the limits in
// gestures.ts can come from a real head and not from typical values.
//
//   npm run muse:record
//
// Stop `npm run muse` first: the two programs use the same OSC port. This
// program is also a bridge, so the glasses continue to work.
// The file goes to muse/recordings/ (not in Git). It has the raw EEG, the
// accelerometer, the contact values, and a mark at each prompt.

import fs from 'node:fs'
import path from 'node:path'
import { lanAddress, startBridge } from './bridge.ts'

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const port = Number(arg('--port') ?? 5000)
const repeats = Number(arg('--repeats') ?? 5)
const dir = path.join(import.meta.dirname, 'recordings')
fs.mkdirSync(dir, { recursive: true })
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
const file = path.join(dir, `muse-${stamp}.csv`)
const out = fs.createWriteStream(file)
out.write('ms,kind,a,b,c,d\n')

const short: Record<string, string> = { '/muse/eeg': 'eeg', '/muse/acc': 'acc', '/muse/gyro': 'gyro', '/muse/elements/horseshoe': 'hsi' }
const seen = { eeg: 0, acc: 0 }
const bridge = await startBridge({
  oscPort: port,
  relay: arg('--host'),
  log: (line) => {
    console.log(`      [${line}]`)
    if (line.startsWith('gesture')) out.write(`${performance.now().toFixed(1)},found,${line.split(/\s+/)[1]}\n`)
  },
  tap: (address, values, now) => {
    const kind = short[address]
    if (!kind) return
    if (kind === 'eeg') seen.eeg++
    if (kind === 'acc') seen.acc++
    out.write(`${now.toFixed(1)},${kind},${values.map((v) => v.toFixed(kind === 'eeg' ? 2 : 4)).join(',')}\n`)
  },
}).catch((e) => {
  console.error(`Cannot listen for OSC on UDP port ${port}: ${e.message}\nStop "npm run muse" first (Ctrl+C in its terminal).`)
  process.exit(1)
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const mark = (label: string) => out.write(`${performance.now().toFixed(1)},mark,${label}\n`)

console.log(`\nRecording to ${file}`)
console.log(`MuseLog must stream to ${lanAddress() ?? 'this computer'} port ${bridge.oscPort}, with Full-rate raw EEG on.\n`)
console.log('Waiting for the headband...')
while (seen.eeg < 500) await sleep(200)
console.log(`The headband sends data${seen.acc ? '' : ' (no accelerometer data yet)'}.\n`)
console.log('Sit or stand as you will in the test. Read each prompt, then do it when you see NOW.\n')
await sleep(3000)

async function hold(label: string, text: string, seconds: number): Promise<void> {
  console.log(`>>> ${text}  (${seconds} seconds)`)
  mark(`start:${label}`)
  await sleep(seconds * 1000)
  mark(`end:${label}`)
  console.log('    done\n')
}

async function trials(label: string, text: string): Promise<void> {
  console.log(`--- ${text}: ${repeats} times ---`)
  for (let i = 1; i <= repeats; i++) {
    console.log(`  get ready (${i} of ${repeats}): ${text}`)
    await sleep(2500)
    console.log('  NOW')
    mark(`now:${label}`)
    await sleep(4500)
  }
  console.log('')
}

await hold('still', 'SIT STILL. Look ahead. Blink as usual.', 15)
await trials('clench2', 'CLENCH YOUR JAW 2 TIMES, short and firm')
await trials('nod', 'NOD 1 TIME: head down, then back up')
await trials('shake', 'SHAKE YOUR HEAD: left, right, left')
await trials('blink2', 'BLINK 2 TIMES, fast and firm')
await hold('talk', 'TALK. Count aloud from 1.', 15)
await hold('move', 'MOVE AS USUAL. Look around, walk some steps, chew.', 20)

console.log(`Done. EEG samples: ${seen.eeg}. Accelerometer samples: ${seen.acc}.`)
console.log(`File: ${file}`)
await new Promise((r) => out.end(r))
await bridge.close()
process.exit(0)
