# ADR 0002: Small Bun signaling service with in-memory rooms

- **Status:** accepted for Milestone 1; room membership behavior refined by ADR 0005
- **Date:** 2026-12-23

## Context

Signaling for one-to-one calls is small: authenticate the socket, validate a
handful of message types, admit at most two clients per room, relay messages,
detect disappeared clients, and tell clients about ICE servers. We want the
service to start in one command and stay easy to audit.

The repository already has a Bun backend scaffold. No code has been committed
to a persistence model or a deployment topology.

## Decision

Build the Milestone 1 signaling service on `Bun.serve` with native WebSockets and
no third-party runtime dependencies. Rooms live in process memory as a map
keyed by room code; each holds at most two participants. Every socket has a
heartbeat and cleanup path. Message payloads are bounded and validated. The
same process serves `/api/health`, `/api/ice`, and (when a build exists) the
static client.

Deployment is one process behind a TLS-terminating proxy. Room state is
intentionally disposable. Horizontal scaling is not supported yet.

## Consequences

- Positive: tiny attack surface and dependency footprint, easy tests, fast
  startup, no database to operate.
- Negative: no high availability of signaling during a deploy; all rooms are
  lost on restart and clients must rejoin by reconnecting. Calls whose media
  path stays up can survive, and reconnecting builds a new pair. (Between
  process restarts, socket drops within the same process now use the grace
  seats in ADR 0005 and do not force renegotiation.)
- Negative: a single process is a capacity ceiling and a single failure domain.
- Positive: because the protocol has no server-side call history, replacing or
  sharding the room store later is a contained change.
- We must not add sticky application state elsewhere without revisiting this
  ADR. For scale-out, choose room-affinity routing or a shared room directory.
