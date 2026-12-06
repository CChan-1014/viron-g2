import { defineConfig, type Plugin } from 'vite'
import { attachRelay } from './relay/relay.mjs'

// Runs the feed relay inside the dev server. The plugin page and the feed then
// share one origin, so no extra network permission or CORS setup is necessary.
function feedRelay(): Plugin {
  return {
    name: 'viron-feed-relay',
    configureServer(server) {
      if (!server.httpServer) return
      const relay = attachRelay(server.httpServer, { log: (line: string) => server.config.logger.info(line) })
      server.middlewares.use('/feed/status', (_req, res) => {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(relay.status()))
      })
    },
  }
}

export default defineConfig({
  plugins: [feedRelay()],
  server: { host: true, port: 5173, strictPort: true },
  build: { target: 'es2022' },
})
