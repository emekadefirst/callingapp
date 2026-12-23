# appCall signaling service

Small Bun/TypeScript WebSocket service for appCall: `/ws` signaling, `/api/health`,
`/api/ice`, and optional same-origin serving of the built client.

It deliberately has no third-party runtime dependencies and no database. Rooms
are in memory, capped at two participants each, and disappear when empty or
when the process exits. An abruptly disconnected seat is held for a grace
window (`SESSION_GRACE_MS`, default 20 s) and requires the same client id plus
private resume token to reclaim; explicit leave frees it immediately. Media
never passes through this service unless the operator configures a separate
TURN relay.

## Scripts

```bash
bun install
bun run dev     # watch mode
bun run start   # serve on HOST:PORT (default 127.0.0.1:8787)
bun test        # signaling + HTTP tests
bun run typecheck
```

Run from the repo root with `npm start` after `npm run build` to serve the client
and backend on one origin. Without `appCall/dist`, the server still starts and
only provides the API/WebSocket.

## Source map

- `index.ts` - entry point, startup/shutdown logging.
- `src/config.ts` - environment parsing, validation, ICE server config +
  short-lived TURN REST credentials.
- `src/signaling.ts` - room/seat registry, grace timers, resume tokens, pairing
  epoch and offerer selection, relay, rate limit, heartbeats, cleanup.
- `src/server.ts` - HTTP/WS routing, origin policy, static files, CSP/security
  headers, `/api/health`, `/api/ice`.
- `test/signaling.test.ts` - HTTP, room/seat, resume/re-pair, protocol,
  liveness, and config coverage.

## Protocol in brief

Protocol version **2**. After connect the client sends
`join { roomId, clientId, resumeToken, name }`.

- Client -> server: `join`, `signal { offer|answer|candidate }`,
  `restart-request`, `leave`, `pong`.
- Server -> client: `welcome { protocol, roomId, you, peers[{id,name,online}],
  maxParticipants, resumed, pairChanged, initiator, epoch }`, `peer-joined`,
  `peer-state { peer }`, `peer-left { peerId, reason: left|disconnected }`,
  `signal { from, signal }`, `restart-request { from }`,
  `error { code, message, fatal }`, `ping`.
- A pure resume (`resumed: true, pairChanged: false`) does not emit
  `peer-joined`; joining/leaving/expiry increments the epoch and a changed
  pairing does emit it. The active peer offers for a changed pairing.
- An offer may carry `reset: true` for a new pairing; its receiver rebuilds
  stale peer-connection state. ICE restarts reuse the peer connection and omit
  `reset`.

Validation lives in [`../shared/protocol.js`](../shared/protocol.js). Full
design and failure behavior are in
[`../docs/01-architecture.md`](../docs/01-architecture.md); configuration and
TURN/coturn deployment are in
[`../docs/05-operations.md`](../docs/05-operations.md).

## Environment

See [`../.env.example`](../.env.example). The important production settings are
`ALLOWED_ORIGINS`, `TURN_URLS`, and either `TURN_SHARED_SECRET` (preferred) or
`TURN_USERNAME`/`TURN_PASSWORD`. `ICE_TRANSPORT_POLICY=relay` forces relay-only
media for verification/privacy; `SESSION_GRACE_MS` controls the held seat.
Keep `HOST=127.0.0.1` behind a TLS-terminating proxy. Run one signaling process
until room affinity or a shared room directory is added.
