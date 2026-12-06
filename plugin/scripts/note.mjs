// Sends a note that is not urgent to the phone app. The phone holds it until
// the wearer has paused, and then shows it at the edge of the glasses display.
//   npm run note -- "Line 1 delayed 4 mins"
//   npm run note -- "Text" 192.168.1.20:5173

import { WebSocket } from 'ws'

const text = process.argv[2]
const host = process.argv[3] ?? 'localhost:5173'
if (!text) {
  console.error('Give the text of the note: npm run note -- "Line 1 delayed 4 mins"')
  process.exit(1)
}
const ws = new WebSocket(`ws://${host}/feed?role=monitor`)
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'note', text }))
  console.log(`Sent to ${host}: ${text}`)
  setTimeout(() => ws.close(), 200)
})
ws.on('error', (e) => {
  console.error(`No relay at ${host}: ${e.message}`)
  process.exit(1)
})
