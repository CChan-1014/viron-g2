// Stand-alone relay, for when the plugin is packaged and no dev server runs.
//   node relay/server.mjs [port]

import http from 'node:http'
import { attachRelay } from './relay.mjs'

const port = Number(process.argv[2] ?? process.env.PORT ?? 8787)
let relay
const server = http.createServer((req, res) => {
  res.setHeader('access-control-allow-origin', '*')
  if (req.url === '/feed/status') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(relay.status()))
  } else {
    res.statusCode = 404
    res.end('Viron feed relay. WebSocket path: /feed')
  }
})
relay = attachRelay(server, { log: console.log })
server.listen(port, () => console.log(`Viron feed relay on port ${port}`))
