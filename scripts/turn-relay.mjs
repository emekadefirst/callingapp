/**
 * TEST-ONLY local TURN relay and impairment point for the E2E lab.
 *
 * node-turn provides UDP TURN with a static long-term credential. We optionally
 * wrap dgram sends on relay ports to drop or delay media packets, emulating a
 * poor relayed path without admin rights or OS network shaping. TURN control
 * traffic and signaling are not impaired.
 *
 * This is not the production relay. Production uses coturn with TLS/443 and
 * short-lived HMAC credentials as documented in docs/05-operations.md.
 */
import dgram from 'node:dgram'
import http from 'node:http'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Turn = require('node-turn')

const port = Number(process.env.TURN_RELAY_PORT || 3479)
const host = process.env.TURN_RELAY_HOST || '127.0.0.1'
const username = process.env.TURN_RELAY_USERNAME || 'appcall-lab'
const password = process.env.TURN_RELAY_PASSWORD || 'appcall-lab-password'
const minPort = Number(process.env.TURN_RELAY_MIN_PORT || 49200)
const maxPort = Number(process.env.TURN_RELAY_MAX_PORT || 49250)
const controlPort = process.env.TURN_RELAY_CONTROL_PORT
  ? Number(process.env.TURN_RELAY_CONTROL_PORT)
  : null

const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0))
const impairment = {
  delayMs: clamp(process.env.TURN_RELAY_DELAY_MS, 0, 2000),
  jitterMs: clamp(process.env.TURN_RELAY_JITTER_MS, 0, 1000),
  lossPercent: clamp(process.env.TURN_RELAY_LOSS_PERCENT, 0, 80),
}

// Only sockets bound to relay ports are media data paths. The TURN listener
// (Allocate, Refresh, CreatePermission, ChannelBind, ...) stays lossless.
const nativeSend = dgram.Socket.prototype.send
dgram.Socket.prototype.send = function (...args) {
  let localPort
  try {
    localPort = this.address().port
  } catch {
    return nativeSend.apply(this, args)
  }
  if (localPort < minPort || localPort > maxPort) return nativeSend.apply(this, args)

  const config = impairment
  if (config.lossPercent > 0 && Math.random() * 100 < config.lossPercent) {
    const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null
    if (callback) process.nextTick(() => callback(null, 0))
    return undefined
  }
  const delay =
    config.delayMs + (config.jitterMs > 0 ? Math.random() * config.jitterMs : 0)
  if (delay < 0.5) return nativeSend.apply(this, args)

  setTimeout(() => {
    try {
      nativeSend.apply(this, args)
    } catch {
      // The allocation may have closed while this packet was queued.
    }
  }, Math.round(delay))
  return undefined
}

const server = new Turn({
  listeningPort: port,
  listeningIps: [host],
  relayIps: [host],
  minPort,
  maxPort,
  authMech: 'long-term',
  credentials: { [username]: password },
  realm: 'appcall.test',
  debugLevel: process.env.TURN_RELAY_DEBUG_LEVEL || 'WARN',
  debug: (level, message) => {
    if (
      process.env.TURN_RELAY_DEBUG_LEVEL ||
      level === 'WARN' ||
      level === 'ERROR' ||
      level === 'FATAL'
    ) {
      console.error(`[turn-relay] ${level} ${message}`)
    }
  },
})

server.start()
console.log(
  `[turn-relay] UDP ${host}:${port}; relay ports ${minPort}-${maxPort}; realm appcall.test`,
)

let controlServer = null
if (controlPort) {
  controlServer = http.createServer((request, response) => {
    if (request.url === '/impair' && request.method === 'POST') {
      let body = ''
      request.on('data', (chunk) => {
        body += chunk.toString()
        if (body.length > 4096) request.destroy()
      })
      request.on('end', () => {
        try {
          const next = JSON.parse(body || '{}')
          impairment.delayMs = clamp(next.delayMs ?? impairment.delayMs, 0, 2000)
          impairment.jitterMs = clamp(next.jitterMs ?? impairment.jitterMs, 0, 1000)
          impairment.lossPercent = clamp(next.lossPercent ?? impairment.lossPercent, 0, 80)
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(impairment))
        } catch {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'invalid_json' }))
        }
      })
      return
    }
    if (request.url === '/impair' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(impairment))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'not_found' }))
  })
  controlServer.on('error', (error) => {
    console.error(`[turn-relay] control server error: ${error.message}`)
  })
  controlServer.listen(controlPort, '127.0.0.1', () => {
    console.log(`[turn-relay] control 127.0.0.1:${controlPort}`)
  })
}

let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  controlServer?.close()
  try {
    server.stop()
  } catch {
    // Best effort while the process is exiting.
  }
  setTimeout(() => process.exit(0), 150).unref()
}

process.on('SIGINT', stop)
process.on('SIGTERM', stop)
