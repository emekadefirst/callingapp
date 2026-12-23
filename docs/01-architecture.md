# appCall architecture

_Status: Milestone 1 + poor-network reliability slice, protocol v2, 2026-12-23_

## The short version

For a one-to-one call there is no reason to send audio through our server.
Browsers negotiate a direct, encrypted WebRTC connection using a small
WebSocket signaling service. The server introduces the two browsers, relays
their session descriptions and ICE candidates, and then stays out of the media
path. When a direct path cannot be found (typical on some mobile and corporate
networks), an operator-configured TURN relay forwards the already-encrypted
packets.

```mermaid
flowchart LR
    A[Caller browser<br/>React UI + CallEngine] -->|WSS: join + SDP + ICE| S[Bun signaling server]
    B[Callee browser<br/>React UI + CallEngine] -->|WSS: join + SDP + ICE| S
    A <==>|DTLS-SRTP / Opus<br/>P2P, or TURN relay| B
    S -.->|/api/ice: STUN + short-lived TURN credentials| A
    S -.->|/api/ice| B
    T[(STUN / TURN)] -. relayed media when needed .-> A
    T -.-> B
```

## Components

| Piece | Location | Responsibility |
| --- | --- | --- |
| Web client | [appCall/](../appCall/) | Lobby and call UI, microphone permission, one `RTCPeerConnection`, signaling reconnect, stats sampling, quality adaptation, diagnostics. |
| Call engine | [appCall/src/call/](../appCall/src/call/) | Browser-only WebRTC lifecycle. UI-free so the transport can later be wrapped by another host. |
| Adaptive policy | [appCall/src/lib/adaptive.js](../appCall/src/lib/adaptive.js) | Pure, testable choice of quality profile and network label from a stats snapshot. |
| Signaling service | [backend/](../backend/) | Serves `/api/health`, `/api/ice`, `/ws`; validates messages; keeps ephemeral rooms with resumable seats (20 s grace), pairing epochs and an offerer; enforces a two-participant limit; heartbeats sockets. |
| Shared protocol | [shared/protocol.js](../shared/protocol.js) | Runtime message validators and constants used by both ends of signaling. |
| Built client | `appCall/dist/` after build | Optional static content served by the backend so the whole app can run on one origin. |

There is no database, message queue, cache, media server, or third-party runtime
service in the Milestone 1 path.

## Call flow

### 1. Start or join

1. The caller enters a display name and chooses **Start a call**. The client
   generates a 12-character room code from an unambiguous 32-character
   alphabet (60 bits of entropy: 32^12). It saves the code in the URL so the
   link is the invite.
2. For **Join**, the code is read from the link or typed in. The browser only
   calls `getUserMedia({ audio: ... })` after this explicit action.
3. The engine fetches `/api/ice` once for this call, creates a single audio-only
   `RTCPeerConnection` with those servers, adds the local microphone track, and
   opens `/ws`. It sends `join` with the room code, its per-tab public
   `clientId`, a private 256-bit `resumeToken`, and display name.
4. The server validates lengths and syntax before touching room state. A room
   admits at most two participants. The first participant waits. The second
   receives a welcome that includes every other seat with its `online` flag;
   the existing active peer gets `peer-joined` with `initiator: true`.
   Welcome also carries `resumed`, `pairChanged`, `initiator`, and the room
   `epoch`.

### 2. Negotiation

The existing participant is always the offerer for a newly completed pair.
This deliberately avoids offer glare. A new pairing uses a **reset offer**
(`reset: true`): the responder rebuilds its peer connection only if it still
has session state, so a browser joining for the first time keeps its fresh
connection. An ICE restart reuses the existing peer connection and sends an
offer without `reset`.

1. Offerer: `createOffer()` -> `setLocalDescription()` -> `signal(offer)`.
2. Joiner: receives `signal(offer)` -> `setRemoteDescription()` -> queues and
   flushes early ICE candidates -> `createAnswer()` -> `setLocalDescription()` ->
   `signal(answer)`.
3. Both sides trickle ICE with `signal(candidate)`. Candidates that arrive
   before the remote description are queued in order.
4. Both sides prefer Opus for the audio transceiver. Sender parameters cap the
   bitrate and enable discontinuous transmission (DTX); Opus's built-in
   forward error correction improves loss resilience. The browser's own
   congestion controller still runs underneath our cap.
5. The remote audio track is attached to one `<audio>` element. There is no
   audio processing graph.

All SDP and ICE messages are relayed only to the other participant in the same
room. The server never interprets or stores SDP.

### 3. Signaling resume without renegotiation

A signaling socket can disappear while the WebRTC media path is still
healthy. Treating that as a new participant would rebuild a working peer
connection, so the server distinguishes a **pure resume** from a **changed
pairing**.

1. On an abrupt socket close the server keeps the seat for
   `SESSION_GRACE_MS` (default 20 s). It sends `peer-state { peer, online:
   false }` to the other active seat; it does not send `peer-left` yet.
   **End call** sends an explicit `leave` and removes the seat immediately.
2. The tab reconnects with the same `clientId` and `resumeToken`. The server
   compares the token in constant time. A wrong token is rejected and does not
   touch the held seat.
3. If the room epoch is unchanged since this seat last saw it, the resume is
   pure: the server sends a welcome with `resumed: true, pairChanged: false`,
   restores `peer-state online: true`, and sends **no** `peer-joined`. Both
   clients keep their `RTCPeerConnection` objects, SDP, and audio.
4. The client keeps the call "Live" whenever its peer connection is still
   connected. If media is not connected after resume, the designated offerer
   performs an in-place ICE restart; the other side sends `restart-request`.
   Even recovery does not replace the peer connection just because the
   WebSocket blinked.
5. A membership change during the outage increments the room epoch. When the
   seat returns with `pairChanged: true`, the active peer is made offerer, gets
   `peer-joined`, and sends a reset offer. If two seats resume separately and
   no offerer was ever chosen, the server promotes the completed pair to this
   same reset handshake.
6. After the grace timer expires without a resume, the seat is removed, the
   epoch increments, and the remaining active seat gets `peer-left:
   disconnected`. A third participant can then take the seat.

The seat record is tiny (id, name, token, socket, last announced epoch, one
timer). It remains RAM-only. The full reasons and tradeoffs are in
[ADR 0005](adr/0005-resumable-signaling-seats.md).

### 4. Adaptive media

Every 1.5 seconds while a peer connection exists, `getStats()` produces a
snapshot: inbound/outbound bitrate, loss fraction, jitter, round-trip time, the
selected candidate pair type, and available outgoing bitrate when the browser
reports it. The raw history is not retained.

| Profile | Sender `maxBitrate` | Intended use |
| --- | ---: | --- |
| Clear | 40 kbps | Healthy path; best voice quality |
| Balanced | 28 kbps | Default on joining |
| Eco | 16 kbps | Constrained path; keep the conversation alive |

All profiles use single-channel microphone capture (requested as `ideal: 1`),
Opus, DTX, and the browser's in-band FEC. The policy in
[`adaptive.js`](../appCall/src/lib/adaptive.js) uses two consecutive poor
samples before stepping down. It needs five consecutive good samples to move
from Eco to Balanced and eight more to move from Balanced to Clear; a fair
sample resets the good streak and an unknown sample is ignored. This prevents
bitrate flapping. The resulting profile is applied with
`RTCRtpSender.setParameters()` (DTX + cap first, then cap-only if a browser
rejects DTX), with a safe fallback if the browser rejects a parameter change.

### 5. Leaving

**End call** sends `leave`, removes the seat immediately, stops every local
track, closes the peer connection and signaling socket, clears timers, and
removes listeners. The peer gets `peer-left: left` and its room stays open as a
one-seat waiting room. Ending is always local and immediate; it never depends
on the network. A dropped socket is different: it holds the seat through grace
and only later produces `peer-left: disconnected` if the holder does not
return.

## Failure and recovery model

| Failure | What the app does | What the user sees |
| --- | --- | --- |
| Signaling socket closes unexpectedly | Reconnect with exponential backoff (0.5 s to 8 s) plus bounded jitter, reusing the per-tab `clientId` and private `resumeToken`. The server holds the seat for 20 s by default. Pause while the browser is offline and retry immediately on `online`. | If audio is still flowing, the call stays "Live"; the panel says the peer's signaling dropped and their seat is held. If media also drops, "Reconnecting...". |
| Same client resumes while its old socket lingers | Server validates the token, closes the stale socket with code 4001, and resumes the same seat. If the pairing is unchanged it sends no `peer-joined` and no renegotiation is triggered. | No interruption to healthy media. |
| Seat stays away past grace | Grace timer removes the seat, increments the room epoch, and notifies the remaining active seat with `peer-left: disconnected`. | Peer is gone; room still open for a new join. |
| Media `disconnected` or `failed` | Give ICE a short grace period (2.5 s disconnected, 0.8 s failed). The designated initiator sends an ICE-restart offer; a responder sends `restart-request` to prompt it. Repeated attempts back off; the user can skip the wait with Retry now. | "Reconnecting..." with a Retry now action. |
| Network changes (Wi-Fi <-> cellular) | Browser ICE handles some changes. A pure signaling resume with dead media triggers an in-place ICE restart; a changed pairing gets a reset offer. | Normal recovery states, no page reload. Local relay lab exercises signaling loss, relayed latency/jitter/packet loss, and ICE restart separately; real handover remains to be tested. |
| Loss / latency / low available bitrate | Step down from balanced to eco; recover when metrics stay healthy. | Connection badge and diagnostics show profile + numbers. In the local relay lab, 300 ms + 40 ms jitter + 5% loss stepped both sides to Eco, and clearing it returned both to Balanced. |
| Room is full | Server rejects the third joiner with `ROOM_FULL`; no participant is evicted. | Clear message with a way back to the lobby. |
| Microphone denied / missing | `getUserMedia` error is mapped to actionable copy before joining. | Inline lobby error, no broken call screen. |

## Trust and privacy boundary

- **Media confidentiality:** WebRTC uses mandatory DTLS-SRTP. A TURN server only
  forwards ciphertext when end-to-end DTLS-SRTP is used; it is not given media
  keys. Signaling is carried over WSS in any HTTPS deployment.
- **Room access:** the room code is an unguessable capability for an ephemeral
  room. A 12-character code from a 32-symbol alphabet carries 60 bits of
  entropy. There are no user accounts or room passwords yet.
- **What the signaling server knows:** room code, chosen display name, client
  IDs, private resume tokens, held-seat state, socket metadata, message timing,
  and SDP/ICE contents. It does not receive audio unless the deployment
  operator inspects TURN (which still only sees ciphertext). A resume token is
  never relayed to the other seat or included in the invite.
- **What the app does not do:** record audio, store call history, load remote
  fonts or analytics, request the microphone before a user action, or persist
  media. Room and held-seat state are RAM-only and disappear when the last
  participant leaves or the process restarts.
- **Hardening still needed before untrusted public deployment:** authenticated
  room creation, per-user/abuse rate limiting at the edge, origin allow-list
  (configuration now exists and is tested), production log hygiene, dependency
  review, TURN quota controls, and independent security review. Milestone 1
  includes basic validation, payload limits, room capacity, optional TURN
  shared-secret credentials, and a private resume capability.

## Deployment shape

```
Internet ──HTTPS/WSS──> reverse proxy or load balancer
                         ├── static appCall/dist (same origin as API)
                         └── one Bun signaling process (ALLOWED_ORIGINS set)
                                  └── /api/ice returns short-lived TURN credentials
Callers ──UDP/TCP/TLS──> STUN + TURN (coturn or a managed provider)
```

One signaling process is intentional for Milestone 1: rooms and grace seats
live in memory.
Horizontal scaling needs room affinity (sticky routing by room code) or an
external room directory; it is an M2 concern. The media path is peer-to-peer
and does not need the signaling process after negotiation.

## Deliberate limits

- The server is authoritative for room membership and held seats, not for
  actual media health. It does not inspect media or verify that two browsers
  completed a call.
- There is no offline ringing, push notification, or native background audio
  policy work; this is a browser-first slice.
- Audio-only means audio-only: no camera permission or video transceiver is
  created.
- Quality labels are derived from a small set of browser-reported stats, not a
  network-layer measurement. Absence of a stat is treated as unknown, never as
  success.

## Related documents

- [Product brief](00-product-brief.md)
- [Architecture decisions](adr/)
- [Roadmap](02-roadmap.md)
- [Testing and budgets](04-testing-and-budgets.md)
- [Operations](05-operations.md)
- [Progress log](PROGRESS.md)
