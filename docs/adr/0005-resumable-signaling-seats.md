# ADR 0005: Resumable signaling seats without forced renegotiation

- **Status:** accepted and implemented, 2026-12-23
- **Supersedes in part:** the immediate-removal behavior described in ADR 0002

## Context

In the first Milestone 1 build, a WebSocket close removed the participant
immediately. The other browser received `peer-left: disconnected`, and when the
same tab reconnected it was treated as a new participant: the existing peer got
`peer-joined` and rebuilt its `RTCPeerConnection`. That is the right response
when the pairing really changes, but it is wasteful and disruptive when only
the signaling socket blinked while WebRTC audio was still healthy. On a poor
network—exactly the environment appCall is meant to handle—the old behavior
could turn a harmless control-channel reconnect into an audible media reset.

Keeping the call session in memory for a short time requires more than a
timer. Both seats might drop, one seat might drop while the other leaves and a
different person joins, or an attacker who learned a public client id might try
to claim the held seat.

## Decision

1. **Seats survive socket loss for a grace window.** `SESSION_GRACE_MS`
   defaults to 20 seconds. On an abrupt socket close the seat stays in the room
   and the active peer receives `peer-state { peer, online: false }`, not
   `peer-left`. An explicit `leave` frame (the **End call** action) still
   removes the seat immediately. Grace expiry emits `peer-left:
   disconnected`.
2. **A private resume token proves seat ownership.** Every call engine creates
   a random 256-bit URL-safe token alongside its public client id. `join`
   carries both; the server stores the token with the seat and requires a
   constant-time match to resume an existing seat. The token is never relayed
   to the other participant and is not placed in invite links.
3. **Pairing epochs separate "same call" from "new pair".** Each room has an
   epoch incremented only when its seat set changes (new seat, leave, expiry),
   and a room-level `offererId`. A seat remembers the last epoch it was told
   about. Welcome carries `resumed`, `pairChanged`, `initiator`, and `epoch`.
   - **Pure resume:** same id + valid token, `pairChanged: false`. The server
     sends a welcome and `peer-state online: true` where needed, but **no**
     `peer-joined`. No renegotiation is requested.
   - **Changed pairing:** the returning seat receives `pairChanged: true`; the
     active peer becomes offerer, gets `peer-joined`, and sends a reset offer.
   - **No offerer yet:** if two seats resume separately and no offerer was ever
     selected (for example, a newcomer waited while the other seat was in
     grace), the second return promotes that pairing to a reset handshake.
4. **Resume is media-aware on the client.** A pure resume keeps the current
   peer connection if it is connected. Only when its own media path is not
   connected does the designated offerer send an in-place ICE-restart offer, or
   the responder send `restart-request`. Signaling recovery must not reset a
   healthy audio path.
5. **Messages always carry active/held state.** Welcome `peers` include every
   other seat with an explicit `online` boolean; `peer-state` updates that flag
   in both directions. The UI can say that a seat is held while audio continues.
6. This changes the protocol version to **2**. It is an intentional
   client/server contract change, not a backward-compatible field addition.

## Consequences

- **Positive:** a brief signaling-socket drop no longer replaces peer
  connections or changes SDP. On the local browser test it resumed in 647 ms
  with identical SDP and the same peer connections while audio kept flowing.
- **Positive:** the server has a small, bounded session record to reason
  about—rooms, seats, tokens, epoch, offerer—which is the foundation for more
  reliable reconnect flows and eventual ringing/session UX.
- **Positive:** explicit hang-up is still immediate and local; grace is not a
  delay before ending a call.
- **Negative:** a disconnected seat reserves room capacity for up to the grace
  window. A third participant cannot take it until the grace expires or the
  holder explicitly leaves. The grace value is a product/resource tradeoff.
- **Negative:** more protocol states and a client that must combine signaling
  state with actual `RTCPeerConnection` state. Unit tests cover pure resume,
  changed pairing, both sides offline, late offerer selection, token rejection,
  grace expiry, and replacement; the browser E2E covers the healthy-resume
  case.
- **Limit:** grace is RAM-only. A signaling-process restart still clears rooms;
  both browsers then rejoin as a new pair and renegotiate. The previous E2E
  restart check still passes. Longer disconnects rely on media recovery and
  then a new pairing, not on a persistent session store.
- **Limit:** the engine does not currently persist a resume token across a page
  reload. Reloading is a new tab identity and therefore a new seat, which can
  be admitted only if the room has capacity.

## Revisit when

- Signaling becomes multi-instance: room affinity or a shared room directory
  must preserve seat/epoch/token semantics.
- Accounts or multi-device presence arrive: a tab-scoped bearer token should
  become an authenticated user/device session.
- Telemetry shows that 20 seconds is the wrong tradeoff for seat availability
  vs. mobile handover recovery.
