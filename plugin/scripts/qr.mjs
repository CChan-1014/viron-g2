// Prints the addresses for this computer and the QR code for the Even app.
//   npm run qr

import { spawnSync } from 'node:child_process'
import os from 'node:os'

const PORT = 5173

function lanAddress() {
  const found = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) found.push({ name, address: a.address })
  }
  // Wi-Fi on a Mac is usually en0.
  return (found.find((f) => f.name === 'en0') ?? found[0])?.address
}

const ip = process.argv[2] ?? lanAddress()
if (!ip) {
  console.error('No network address found. Connect to Wi-Fi, or give the address: npm run qr -- 192.168.1.20')
  process.exit(1)
}

console.log(`
Plugin page (scan the QR below in the Even app):  http://${ip}:${PORT}
Mock sensor page (open in a browser):             http://${ip}:${PORT}/mock.html
Address to type in the Viron Sense phone app:     ${ip}:${PORT}
`)
const r = spawnSync('npx', ['evenhub', 'qr', '--url', `http://${ip}:${PORT}`], { stdio: 'inherit' })
process.exit(r.status ?? 1)
