# appCall progress log

This is the running engineering diary. Newest entries are at the top. Each
entry records what changed, how it was checked, what it cost, and what is next.

## 2026-12-23 - Poor-network reliability slice: resumable seats and a TURN impairment lab

**Direction set**

- Confirmed the boundary in [ADR 0006](adr/0006-webrtc-is-the-media-engine.md):
  appCall owns signaling, sessions, adaptive policy, recovery UX, deployment,
  and evidence; WebRTC is the open media engine (Opus, jitter buffer, echo
  cancellation, DTLS-SRTP, RTT/loss handling, congestion control). We are not
  rewriting a codec or replacing `RTCPeerConnection`.
- Treated the guidance as the start of M2 rather than redoing M1: own coturn
  for production, keep call state through short signaling outages, force
  relayed traffic in tests, inject poor network conditions, and record
  defensible numbers.

**Built**

- **Resumable signaling seats (protocol v2).** A seat now survives an abrupt
  socket close for `SESSION_GRACE_MS` (default 20 s). The peer receives
  `peer-state { online:false }` instead of `peer-left`; the seat is held until
  the client returns with the same public client id and private 256-bit resume
  token or the grace expires. Explicit **End call** still removes the seat
  immediately.
- **Pure resume does not disturb media.** Rooms track a pairing epoch and
  room-level offerer. A return with an unchanged pairing sends no `peer-joined`
  and no reset offer; clients keep the same peer connections and SDP. If media
  is not actually connected, the designated offerer does an in-place ICE
  restart (or the responder sends `restart-request`). If membership changed
  during the outage, the pairing gets a normal reset offer. Tests also cover
  both seats returning in either order, a new seat taking the other slot during
  grace, and the no-offerer case when the second offline seat returns.
- The invite/header UI and call-health panel now show a held/offline peer
  without falsely ending or relabelling a live call.
- **Forced relay configuration.** `ICE_TRANSPORT_POLICY=relay` flows from
  backend config `/api/ice` to the client `RTCPeerConnection`, and
  `TURN_USERNAME`/`TURN_PASSWORD` static credentials are exercised alongside
  the existing coturn-style HMAC mode.
- **Test-only relay + impairment lab.** `scripts/turn-relay.mjs` runs
  `node-turn` on a LAN IPv4 interface and wraps relay-port `dgram` sends to
  inject delay, jitter, and loss at runtime through a localhost control port.
  It is isolated from the world-facing TURN control protocol and is not a
  production relay. `scripts/e2e.mjs` now runs both a direct call and a
  relay-only impaired call.
- `docs/adr/0005-resumable-signaling-seats.md` and ADR 0006 record the
  session behavior and the from-scratch boundary. Architecture, roadmap,
  testing/budgets, operations, `.env.example`, and README files were updated.

**What was verified**

- `npm run verify` passes: 24 client tests (111 assertions), **18 backend tests
  (127 assertions)**, client lint, backend type-check, production build and
  budget gate.
- Production-style bundle: **80.77 KiB gzip JS** (budget 85), **6.72 KiB CSS**
  (budget 15), **87.49 KiB total** (budget 100). The reliability slice added
  roughly 0.7 KiB gzip.
- `npm run test:e2e` passes with Chrome 159, `ALLOWED_ORIGINS` set to the test
  origin, synthetic audio, and **12 checks**:
  - **447 ms** join->both-live direct call; audio payload ~20-22.6 kbps each
    direction on Balanced.
  - **647 ms** signaling-only socket-drop resume with **the same peer
    connections and identical remote SDP**, no re-negotiation, audio flowing
    before and after.
  - Injected ICE failure recovers on the **same** peer connection in the test
    (new remote SDP on both sides, recoveries counter increments, audio
    resumes).
  - Killing/restarting the signaling process: both browsers renegotiate and
    return live in **712 ms** with audio.
  - **Relay-only call** via a local TURN relay: both selected candidate pairs
    are `relay` (local and remote), the UI reads **Relay**, call setup measured
    **2276 ms** including new page loads, and audio flows (~19.5-22.1 kbps
    payload each direction before impairment).
  - **Real relayed impairment:** +300 ms delay, 40 ms jitter, 5% loss on relay
    media ports only. Both sides stayed connected, RTT rose to **630 / 677 ms**,
    and both stepped **Balanced -> Eco** in **7016 ms**. Payload moved to
    ~12 kbps per direction. Clearing impairment returned both to **Balanced**
    in **15904 ms**, with RTT back to 3 / 2 ms and payload ~20.6-22.4 kbps.
  - Mute toggled the actual sender track; hang-up left every captured peer
    connection closed, every track ended, every socket closed. Zero unexpected
    browser errors.
- Screenshot added at [docs/screenshots/call-relay.png](screenshots/call-relay.png)
  showing the Relay audio path; existing screenshots were refreshed.

**Problems found and fixed**

- **Offerer deadlock design bug.** Two seats could each survive their own
  offline period and resume separately with no offerer ever selected (new
  participant waits while the original seat is in grace; original resumes
  while the new one is offline; then the new one returns). Tracking only a
  per-seat `seenEpoch` left both as responders. A room-level `offererId` plus a
  missing-offerer promotion now turns that completed pair into a normal reset
  handshake; backend test covers it.
- **Chrome 159 would not allocate a TURN candidate against a loopback TURN
  address.** The first relay E2E timed out in `Reconnecting` with no relay
  candidates. Verbose relay and browser diagnostics showed no allocation
  packets reached `127.0.0.1`. Binding the test relay to the machine's LAN
  IPv4 address made real TURN allocations, relay pairs, and media flow work.
  The E2E script now auto-detects a non-internal IPv4 (override:
  `E2E_TURN_HOST`).
- The first relay request form using `?transport=udp` was ruled out as the
  cause during diagnosis by testing both forms; loopback addressing was the
  actual blocker. The forced-relay E2E keeps the explicit UDP URL.
- We had to inspect the npm `node-turn` source to add impairment safely: the
  wrapper applies only to sockets whose local port is in the relay range, not
  to the TURN listener. That keeps Allocate/Refresh/permission control intact.

**Costs and limits**

- `node-turn` is a root **dev-only** dependency added for the relay test. It is
  an older package (0.0.6) and brings deprecated transitive dev packages; none
  are in the production bundle or runtime. Production instructions remain
  coturn with TLS/443 and HMAC credentials.
- No real coturn, TLS/443 certificate path, CGNAT/carrier network, actual
  Wi-Fi -> cellular handover, OS-level `tc netem`, or real phone has been
  tested yet. The impairment lab tests RTP through a local UDP relay on one
  machine.
- No MOS/PESQ/POLQA quality score or repeated multi-condition success-rate
  matrix yet; latest evidence is one deterministic impairment condition with
  RTT/profile/payload/connection outcomes. Do not present it as a field SLO.
- Still no accounts, ringing/accept-reject product state, push, group/SFU,
  video, native shell, or security/accessibility audit. All state, including
  grace seats, is in memory and single-process.

**Next risks to retire**

1. Deploy real coturn on a VPS with TLS/443 and HMAC REST credentials, then
   place a forced-relay call across two real networks (Wi-Fi and mobile data)
   on phones.
2. Add a repeatable matrix of loss/latency/jitter/bandwidth conditions with N
   repeated calls, record call success rate and recovery time, and add
   audio-quality scoring (PESQ/POLQA-like) rather than only transport stats.
3. Exercise actual ICE candidate changes/handover and add browser/device matrix
   coverage (Safari/Firefox/Edge/iOS/Android) plus battery/memory profiling.

## 2026-12-23 - Milestone 1 local voice core delivered

**Built**

- A dependency-free Bun signaling service: validated `/ws` protocol, two-person
  rooms, offerer selection, offer/answer/ICE relay, heartbeats, rate and payload
  limits, stale-socket replacement, cleanup, `/api/health`, `/api/ice`, STUN,
  static credential TURN, and preferred short-lived HMAC TURN credentials.
  When the client build exists it serves the app, APIs, WebSockets, SPA
  fallback, security headers, and CSP from one origin.
- A browser call engine (`appCall/src/call/CallEngine.js`) with one audio-only
  `RTCPeerConnection`, Opus preference, guarded DTX + bitrate caps, a fixed-size
  stats baseline, adaptive profiles, signaling reconnect, ICE restart,
  restart-request relaying, and complete local teardown.
- A client UI with a responsive lobby, start/join modes, current-room URL
  invites, copy-link feedback, waiting room, connected/reconnecting/failed
  states, mute, hang-up, network badge, three-step voice ceiling display, live
  diagnostics, and a privacy explanation. No remote fonts or images.
- Shared protocol validators/constants in `shared/protocol.js`, workspace
  scripts for dev/build/budget checks/verification/E2E, `.env.example`, and
  `.gitignore`.
- Living docs: [product brief](00-product-brief.md),
  [architecture](01-architecture.md), [roadmap](02-roadmap.md),
  [testing and budgets](04-testing-and-budgets.md),
  [operations](05-operations.md), and ADRs 0001-0004.

**What was verified**

- `npm run verify` passes: client lint, backend type-check, build + budget gate,
  24 client logic tests (111 assertions), and 13 signaling tests (88 assertions).
- `npm run test:e2e` passes on the production build with Chrome 159, fake audio,
  STUN disabled, and `ALLOWED_ORIGINS` enabled. It measured **658 ms** from
  pressing Join to both contexts connected, about **20-22.5 kbps** payload per
  direction on Balanced, **638 ms** to recover after killing/restarting the
  signaling server, and a successful fault-injected **ICE restart on the same
  peer connection** with changed remote SDP and resumed audio. Hang-up leaves
  every captured peer connection `closed`, every track `ended`, and every
  socket closed. There were zero unexpected browser console/page errors.
- Built size: **80.09 KiB gzip JS** (budget 85), **6.72 KiB gzip CSS** (budget
  15), **86.81 KiB total** (budget 100). No third-party page requests.
- `npm run dev` was smoke-tested through the Vite proxy on port 5180 with two
  browser contexts; the call connected with no browser errors.
- Screenshots: [landing](screenshots/landing.png),
  [waiting room](screenshots/call-waiting.png),
  [connected desktop](screenshots/call-connected.png),
  [landing mobile](screenshots/landing-mobile.png), and
  [call mobile](screenshots/call-mobile.png).

**Problems found and fixed during verification**

- The first E2E attempt timed out in "Reconnecting". Chrome rejected
  `setRemoteDescription(string)` because it expects an
  `RTCSessionDescriptionInit` object. The engine now passes
  `{ type: 'offer' | 'answer', sdp }`; both real browser contexts subsequently
  connected. This is why the browser gate exists in addition to unit tests.
- ICE `connected` can fire a beat before DTLS moves `connectionState` through
  `connecting`. The initial event handling briefly relabelled a healthy new
  connection as reconnecting. Only the final connected state now marks a call
  live; `connecting` does not regress an already-live label.
- With `ALLOWED_ORIGINS` enabled, same-origin GET fetches/probes without an
  `Origin` header were rejected on `/api/*`. API requests now require an
  allowed origin only when the browser supplies one; WebSocket upgrades still
  require an explicitly allowed origin. A backend test covers the probe case
  and the E2E run now uses the allow-list.
- The machine's existing Vite app occupied 5173. appCall's dev web port moved
  to **5180** with `APP_CALL_WEB_PORT` / `PORT` overrides, without touching the
  other app.

**Costs and limits**

- Runtime dependencies remain React + React DOM; `playwright-core` is a
  root dev-only test dependency. Chromium is not downloaded by the repo.
- No real TURN service, shaped network, mobile handset, non-Chromium browser,
  long soak, battery/memory profile, or independent security/accessibility
  audit has been exercised yet. These are enumerated in
  [testing and budgets](04-testing-and-budgets.md).
- The workspace still has no git metadata; no commits were made. Files and
  generated evidence exist in the working tree.

**Next risks to retire**

1. Provision a real TURN service and force relay on real phones; confirm a call
   on symmetric NAT/corporate networks.
2. Run the adaptive and ICE-restart paths under real packet loss, jitter,
   bandwidth ceiling, blackholing, and Wi-Fi -> cellular handover; tune the
   policy from recorded evidence.
3. Test Safari/Firefox/Edge and low-end Android/iOS behavior (background audio,
   headset routing, lock screen) before promising WhatsApp-class reliability.
4. Then decide the product layer: identity/signed invites, incoming-call
   ringing and push, history/presence; group calls need an SFU ADR.

**Assumptions still to confirm**

- A host app will embed this web core rather than requiring native-first.
- Self-hosted TURN is acceptable for the field beta.
- Room-link access is sufficient for private beta; accounts and approval flow
  can follow.

## 2026-12-23 - Foundation and Milestone 1 kickoff

**Starting point**

- Workspace contained a fresh React 19 + Vite scaffold under `appCall/` and a
  one-line Bun backend scaffold under `backend/`.
- There was no git metadata, application code, database, deployment config, or
  prior documentation in the workspace.
- Runtime available: Bun 1.4.4, Node 22.17.1, Chrome installed locally.

**What we decided**

- Build the first real slice as one-to-one, browser-to-browser voice over
  WebRTC, with a Bun WSS signaling service and optional TURN.
- Treat 1:1 as a deliberate boundary; group calling will need an SFU.
- Use three sender caps (40 / 28 / 16 kbps) with hysteretic, stats-driven
  transitions and no Web Audio graph.
- Keep the runtime dependency list at React and nothing else; measure bundle
  and data budgets every milestone.
- Make the room link the invite for now; accounts, ringing, push, and history
  are later milestones.

**Artifacts so far**

- [Product brief](00-product-brief.md)
- [Architecture](01-architecture.md)
- [Roadmap](02-roadmap.md)
- [Testing and budgets](04-testing-and-budgets.md)
- [Operations](05-operations.md)
- ADRs 0001-0004 under [`docs/adr/`](adr/)

**Open assumptions**

- The target product is web-first; native shells follow after the call core is
  proven.
- A self-hosted STUN/TURN service is acceptable for production.
- The host-app embedding boundary is not needed for Milestone 1.

**Next risk to retire**

Can the signaling, negotiation, and reconnect paths be exercised reliably in
automated tests, and can two real browser contexts exchange audio with a small
download footprint?
