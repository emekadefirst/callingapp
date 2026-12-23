# appCall

**Clear calls, even on a bad line.**

appCall is a lightweight, resilient, one-to-one voice call that lives in the
browser. It uses open WebRTC as the media engine, its own small Bun WebSocket
service for signaling and resumable sessions, and plain React for the
interface. No account, download, calling SDK, or media cloud is needed to start
a call. The boundary is recorded in
[ADR 0006](docs/adr/0006-webrtc-is-the-media-engine.md): we own the system
around the media engine; we do not rewrite Opus or ICE.

![appCall connected call view on desktop](docs/screenshots/call-connected.png)

## Status

**Milestone 1 plus a poor-network reliability slice works locally and is
verified.** This is a real calling prototype ready for field testing, not yet a
production-ready WhatsApp replacement. See
[what is still missing](#what-is-not-here-yet).

Working today:

- Start a private room or join from a link / 12-character code.
- Browser-to-browser, encrypted WebRTC audio with Opus and no media server in
  the normal path.
- 60-bit unguessable room capability (32-symbol alphabet, 12 characters).
- Three adaptive sender ceilings: **Eco 16**, **Balanced 28**, **Clear 40**
  kbps, with hysteresis and a live connection badge.
- **Resumable signaling seats:** a brief socket drop holds the participant's
  seat for 20 s. A pure resume keeps the same peer connections and SDP and does
  **not** renegotiate; pairing changes still get a normal reset offer. Explicit
  hang-up is immediate.
- In-place ICE restarts for actual media failure, a manual Retry now action,
  and clear waiting/reconnecting/failed/held-seat states.
- Mute, hang up, copy invite, call timer, peer status, and a call-health panel
  with RTT, loss, jitter, ICE path, codec, recovery count, and current profile.
- Complete local cleanup: peer connection closed, tracks ended, socket closed.
- Configurable STUN, TURN static credentials, short-lived HMAC TURN REST
  credentials, and `ICE_TRANSPORT_POLICY=relay`; optional same-origin static
  serving with strict CSP.
- A **test-only TURN relay and impairment lab** that forces relay-only audio,
  injects delay/jitter/loss on the real relayed media path, and verifies the
  adaptive profile degrades and recovers.

## Try it

Prerequisites: **Bun 1.4+**, **Node 22+**, and npm. Chrome is only needed for
the optional browser E2E gate.

From a clean checkout:

```bash
npm install
npm --prefix appCall install
cd backend && bun install && cd ..
```

Development with hot reload:

```bash
npm run dev
```

Open **http://127.0.0.1:5180** in two separate browsers, profiles, or devices.
Enter a name, start a call, copy the invite link from the waiting room, and
open it in the second browser. Allow microphone access when asked. Use
headphones (or two devices) to avoid feedback between tabs on one machine.

`npm run dev` starts Vite on 5180 and signaling on 8787; Vite proxies `/api` and
`/ws` to Bun. Both ports can be overridden with `APP_CALL_WEB_PORT` and `PORT`.

Production-style single port (Bun serves the built client, APIs, and WebSocket):

```bash
npm run build
npm start
# http://127.0.0.1:8787
```

Copy [`.env.example`](.env.example) to `.env` for STUN/TURN, origin allow-list,
or serving options. For production, put HTTPS/WSS in front of one signaling
process and configure TURN. See [operations](docs/05-operations.md).

## Verify

```bash
npm run verify       # lint + types + build/budgets + 42 unit/backend tests
npm run test:e2e     # local Chrome: direct + relay-only + impaired WebRTC audio
```

The E2E gate rebuilds the client, starts its own backend on port 8790 with an
origin allow-list, uses Chrome's synthetic microphone, and covers setup, audio
byte flow, mute, a signaling-only socket drop with **same PC/SDP resume**, an
injected ICE failure + in-place restart, a signaling process restart with
renegotiation, hang-up cleanup, a relay-only call, and adaptive degradation +
recovery under **300 ms delay, 40 ms jitter, and 5% loss** on the relayed media
path. It writes screenshots and measured evidence to
[`docs/evidence/`](docs/evidence/).

The test relay uses `node-turn` over UDP on the machine's LAN IPv4 interface
(Chrome would not allocate against loopback). It is **not** production coturn.
`playwright-core` and `node-turn` are dev-only dependencies; both are installed
by `npm install` at the repo root, and Chrome is your installed browser
(`CHROME_PATH` can point to it). See
[testing and budgets](docs/04-testing-and-budgets.md) for the exact scope.

Latest local evidence:

| Measurement | Result |
| --- | ---: |
| Client JavaScript | **80.77 KiB gzip** (budget 85) |
| Client CSS | **6.72 KiB gzip** (budget 15) |
| JS + CSS | **87.49 KiB gzip** (budget 100) |
| Join press -> both contexts live (direct) | **447 ms** on local loopback |
| Balanced payload, each direction | **~20-22.6 kbps** in synthetic-audio samples |
| Signaling-socket drop -> live again, same PCs and SDP | **647 ms** |
| ICE-restart test (fault-injected at the browser state boundary) | **1321 ms** elapsed, including deliberate waits |
| Signaling process restart -> both contexts live again | **712 ms** |
| Forced relay-only call via local TURN relay | **2276 ms** setup, local and remote candidates both `relay` |
| 300 ms delay + 40 ms jitter + 5% relay media loss | Both sides **Balanced -> Eco** in **7016 ms**; RTT 630 / 677 ms |
| Clear impairment -> both sides **Eco -> Balanced** | **15904 ms** |
| Captured browser errors | **0** |

These are local observations with fake audio, not mobile-network SLOs. The
full method and unverified cases are in
[testing and budgets](docs/04-testing-and-budgets.md).

## How it works

```mermaid
flowchart LR
    A[Caller browser] -->|WSS: join, SDP, ICE| S[Bun signaling]
    B[Callee browser] -->|WSS: join, SDP, ICE| S
    A <==>|DTLS-SRTP encrypted Opus audio| B
    S -.->|STUN / short-lived TURN credentials| A
    S -.->|STUN / short-lived TURN credentials| B
```

- The signaling server introduces the two browsers and holds session seats; it
  never carries audio. If a direct path is impossible, an operator-configured
  TURN relay forwards encrypted packets.
- One existing participant offers whenever a new pair forms. A new pairing uses
  a reset offer so a reconnecting counterpart rebuilds stale peer-connection
  state. A **pure signaling resume** keeps the pairing epoch, sends no new
  offer, and leaves healthy media alone. An ICE restart also uses the same peer
  connection.
- The server holds an abruptly disconnected seat for 20 s and requires the
  private resume token to reclaim it; an explicit End call frees the seat
  immediately. A changed membership during the outage triggers a new pairing.
- `RTCPeerConnection.getStats()` is sampled once every 1.5 seconds into a
  fixed-size snapshot. Two poor samples step the bitrate ceiling down; a long
  run of good samples steps it back up. The browser's native congestion
  controller still decides the actual rate below our ceiling.
- Media stays in the browser's native WebRTC pipeline: no Web Audio graph, no
  recording buffer, no uploaded audio, no retained per-sample history.

More detail: [architecture](docs/01-architecture.md) and
[decision records](docs/adr/).

## Repository map

| Path | Contents |
| --- | --- |
| [`appCall/`](appCall/) | React 19 + Vite web client: lobby, call UI, call engine, adaptive policy, signaling client, telemetry extraction. |
| [`backend/`](backend/) | Bun signaling service: resumable seats, pairing epoch/offerer, validation, heartbeats, ICE config, static serving, tests. |
| [`shared/protocol.js`](shared/protocol.js) | Dependency-free protocol constants, validation, room-code helpers used by both sides. |
| [`scripts/`](scripts/) | Dev orchestration, build + budget gate, verification, Playwright E2E, test-only TURN relay + impairment control. |
| [`docs/`](docs/) | Product brief, architecture, roadmap, ADRs, testing/budgets, operations, progress diary, evidence, screenshots. |

## What is not here yet

- **Production TURN and real-network validation.** Relay-only audio and
  adaptive behavior under local relayed delay/jitter/loss are verified with a
  test-only `node-turn` relay. A real coturn VPS with TLS/443 and HMAC REST
  credentials, carrier/CGNAT networks, real Wi-Fi -> cellular handover,
  OS-level shaping, phones, and audio-quality (MOS-like) scoring are next.
- **Device/browser breadth.** Only Chrome 159 on Windows was exercised.
- **Ringing and lifecycle.** Joining a room auto-connects; there is no
  invite/ring/accept/reject state, incoming-call UI, push notification,
  contacts, call history, background wake-up, CallKit/ConnectionService, or
  native shell.
- **Group calls, video, screen share, recording, transcription.** Group calls
  need an SFU and a new ADR; adding video is not a small extension of the
  current bitrate policy.
- **Production hardening.** No accounts, signed invites, per-IP abuse controls,
  independent security review, load/soak results, or accessibility audit yet.
  Signaling is a single in-memory process; rooms do not survive a restart,
  though reconnecting clients recover as described in operations.

The ordered path from here is in the [roadmap](docs/02-roadmap.md) and the
latest decisions, bugs found, and evidence are in the
[progress log](docs/PROGRESS.md).

## Documentation

- [Product brief](docs/00-product-brief.md) - the promise, scope, targets, and
  assumptions to confirm.
- [Architecture](docs/01-architecture.md) - flows, adaptation, failure model,
  trust boundary, deployment shape.
- [Roadmap](docs/02-roadmap.md) - M0/M1 delivered; M2 field-ready beta, M3 group
  SFU, M4 native embedding, M5 richer media.
- [Testing and budgets](docs/04-testing-and-budgets.md) - commands, inventory,
  latest measurements, evidence limits.
- [Operations](docs/05-operations.md) - env vars, TURN/coturn, TLS proxy,
  restart/scaling behavior, troubleshooting, production checklist.
- [ADRs](docs/adr/) - WebRTC P2P first, Bun in-memory signaling, adaptive Opus
  profiles, browser-first with no extra runtime, resumable seats, and the
  from-scratch/media-engine boundary.
- [Progress log](docs/PROGRESS.md) - the running engineering diary.
