# Testing and budgets

_Status: measured locally on 2026-12-23 after the resumable-session and TURN-lab
reliability slice. Machine-readable output is in [`docs/evidence/`](evidence/);
the newest run is [`last-e2e.json`](evidence/last-e2e.json) and
[`build-size.json`](evidence/build-size.json)._

## How to run the checks

| Command | What it does |
| --- | --- |
| `npm run verify` | Client lint, backend type-check, production build, gzip budget gate, 24 client logic tests, 18 backend signaling/session tests. |
| `npm run test:unit` | Adaptive policy, telemetry extraction, invite/format/media helpers, reconnect backoff. |
| `npm run test:backend` | HTTP surface, room membership, resumability, validation, relaying, grace/expiry, heartbeats, capacity, static serving, ICE policy. |
| `npm run test:e2e` | Rebuilds, starts an isolated backend on port 8790, launches local Chrome, runs a real two-context WebRTC call with direct and relay-only paths, injects signaling/media/network faults, and writes screenshots + evidence. |
| `npm run test:e2e` with `E2E_HEADED=1` | The same gate with a visible Chrome window. |
| `npm run turn:lab` | Runs only the test TURN relay (`scripts/turn-relay.mjs`). Used by E2E for the relay lab; not a production server. |

The E2E gate needs the two root dev dependencies (`npm install`): `playwright-core`
and the test-only `node-turn`. It needs a local Chrome/Edge/Chromium
(`CHROME_PATH` can point at it). It does **not** download a browser and does not
need a real microphone: Chrome's synthetic media device supplies audio, while
the UI is still driven through real clicks and form input.

The relay lab binds UDP on a non-loopback IPv4 address of this machine
(auto-detected; override with `E2E_TURN_HOST`). Chrome 159 did not allocate
relay candidates against `127.0.0.1`; using the LAN interface made real TURN
`Allocate` / permission / channel traffic flow. The relay uses UDP 3479,
relay range 49200-49250, and a localhost-only control endpoint on 3480. A host
firewall may need to permit these local test ports. The TURN URLs/credentials
are returned by the backend under test; the relay is **not** a managed service.
In a restricted sandbox, launch Node/Chrome with enough access for the browser
process and its temporary profile.

## Test inventory

### Client logic - 24 tests, 111 assertions

- **Adaptive policy (10 tests).** Missing stats are `unknown`, not healthy;
  each poor threshold independently degrades; two consecutive poor samples
  step down; fair breaks a poor run; five good samples recover eco -> balanced;
  eight further good samples recover balanced -> clear; profiles clamp at both
  ends; stale good streaks cannot skip a level; invalid state falls back safely.
- **Telemetry (5 tests).** Fixed-size baseline without invented first-sample
  rates; bitrate/loss/RTT/jitter/path/codec extraction; candidate-pair
  fallback; counter resets return null rather than negative data; empty reports
  are valid unknown samples.
- **Invite, formatting, and microphone errors (6 tests).** Invite links drop
  unrelated query state; pasted formatting is normalized; initials/duration/
  avatar tone behave at boundaries; microphone error names become actionable
  copy.
- **Reconnect backoff (3 tests).** Exponential growth, jitter bounds, the
  8-second cap, and invalid input guards.

### Signaling and session service - 18 tests, 127 assertions

HTTP health and headers, STUN response, TURN REST credential derivation, ICE
policy validation, origin allow-list behavior for APIs and WebSockets, static
client serving and SPA fallback, traversal rejection, two-participant joins and
offerer role, offer/answer/candidate/restart-request relay, malformed signal
isolation, room-full refusal without eviction, explicit leave versus abrupt
disconnect with a held seat, grace expiry and seat reuse, pure resume with no
peer-joined/re-offer, same-client stale-socket replacement with a valid token,
both seats dropping and resuming in either order, a new participant taking the
other seat during grace then re-pairing on return, no-offerer promotion when
both offline seats resume separately, wrong resume token rejection, invalid
handshake rejection, room capacity cap, heartbeat timeout, join timeout, and
configuration validation.

### Two-browser E2E and relay lab - 12 checks

Chrome **159.0.8154.113** on Windows. Production build served with CSP and
`ALLOWED_ORIGINS=http://127.0.0.1:8790`. Synthetic microphone input. The main
call uses loopback host candidates with STUN disabled. A second pass uses
`ICE_TRANSPORT_POLICY=relay` against the local `node-turn` UDP relay.

1. Desktop and phone-sized lobby load without horizontal overflow.
2. Creating a room generates a 12-character code, URL invite, copyable link,
   and clipboard contents that match.
3. The callee opens the invite in a separate browser context; the room code is
   prefilled and join mode is selected.
4. Both browsers reach a live WebRTC audio path. Both start **Balanced**.
5. Media is actually flowing: each side has a live remote audio track in an
   unpaused `<audio>` element, and byte counters increase in both directions
   over a 1.6-second sample.
6. Mute flips the real local sender track's `enabled` flag off and back on;
   the button exposes the state with `aria-pressed`.
7. **Signaling-only drop:** close only the caller's WebSocket while the backend
   stays up. The callee stays `Live` (its peer-online flag goes false then true),
   the caller reconnects with the same client id + private resume token, and
   both sides keep the **same peer-connection count and identical remote SDP**.
   No renegotiation is triggered; audio bytes keep flowing after resume.
8. **Injected ICE failure:** override the offerer's reported connection state
   to `failed`. The UI enters `Reconnecting`, the engine performs an ICE-restart
   offer on the **same** `RTCPeerConnection` (connection count unchanged on both
   sides), the callee accepts a new remote SDP, the answer arrives, the UI
   returns to `Live`, the recoveries counter increments, and media bytes flow
   again.
9. **Signaling process restart:** kill and restart the backend. Both browsers
   stay in the call, automatically reconnect as a new pair, receive new peer
   connections via renegotiation, return to `Live`, and resume flowing audio.
10. **Hang-up:** the callee leaves explicitly; the caller receives the `left`
    state and stays in the waiting room. The callee's peer connections are all
    `closed`, its tracks all `ended`, and its sockets all closed. The caller
    then ends the call, returns to the lobby, and its URL query, peer
    connections, tracks, and sockets are all cleaned up.
11. **Forced relay:** start the local TURN relay and a backend with
    `TURN_URLS=turn:<lan-ip>:3479?transport=udp`, static credentials, and
    `ICE_TRANSPORT_POLICY=relay`. Two fresh contexts connect. Both selected
    ICE candidate pairs have `local candidate type = relay` and `remote candidate
    type = relay`; the UI's Audio path reads **Relay**; audio bytes flow.
12. **Relayed impairment and adaptation:** while that relay-only call is live,
    make the relay drop/delay only its relay-port `dgram` sends:
    **+300 ms delay, 40 ms jitter, 5% packet loss** (per packet, each direction).
    TURN control traffic and signaling are not impaired. Both sides remain
    connected, their RTT rises (measured 630 / 677 ms), and both adaptive
    policies step **Balanced -> Eco** after two poor samples. Clear the
    impairment; both return to **Balanced** after consecutive good samples.
    Audio keeps flowing throughout, at the lower cap while impaired.

No unexpected browser console or page errors occurred in the latest run.

## What the latest run measured

These are local, synthetic-audio observations and **not** field SLOs. They are
valuable as deterministic regression evidence: every scenario runs on the same
host against the real browser WebRTC stack, with actual RTP through the test
relay in the last two checks.

| Measurement | Latest run |
| --- | ---: |
| Lobby -> live direct call from callee pressing Join (both contexts connected) | **447 ms** |
| Payload received / sent, caller, initial Balanced call | **20.2 / 20.4 kbps** |
| Payload received / sent, callee, initial Balanced call | **22.1 / 22.6 kbps** |
| Signaling-only socket drop -> live again on same connections/SDP | **647 ms** |
| Payload received / sent, caller, after pure signaling resume | **22.3 / 22.3 kbps** |
| Payload received / sent, callee, after pure signaling resume | **20.9 / 21.9 kbps** |
| ICE-restart test elapsed (includes deliberate 800 ms grace + 1.3 s observation wait) | **1321 ms** |
| Reconnected after clearing the injected connection state | **6 ms** |
| Payload received / sent, caller, after ICE-restart test | **26.0 / 21.9 kbps** |
| Payload received / sent, callee, after ICE-restart test | **24.2 / 30.7 kbps** |
| Signaling process restart -> both contexts live on fresh connections | **712 ms** |
| Payload received / sent, caller, after process restart | **16.9 / 18.0 kbps** |
| Payload received / sent, callee, after process restart | **21.7 / 21.5 kbps** |
| Relay-only call setup (includes new page loads + two `getUserMedia` calls) | **2276 ms** |
| Payload received / sent, relay caller, unimpaired relay | **19.5 / 20.5 kbps** |
| Payload received / sent, relay callee, unimpaired relay | **21.6 / 22.1 kbps** |
| Impairment applied | **300 ms delay, 40 ms jitter, 5% loss** |
| Balanced -> Eco on both sides under impairment | **7016 ms** |
| RTT reported under impairment, caller / callee | **630 ms / 677 ms** |
| Payload received / sent, caller, Eco under impairment | **12.4 / 12.5 kbps** |
| Payload received / sent, callee, Eco under impairment | **12.7 / 11.7 kbps** |
| Clear impairment -> both sides back at Balanced or better | **15904 ms** |
| RTT after clearing, caller / callee | **3 ms / 2 ms** |
| Payload received / sent, caller, after recovery | **20.6 / 22.4 kbps** |
| Payload received / sent, callee, after recovery | **22.0 / 22.4 kbps** |
| Unexpected browser errors | **0** |

The 26-31 kbps readings in the "after ICE-restart" row were taken after the
Adaptive policy had been healthy long enough to raise the sender ceiling to
**Clear (40 kbps)**. That is expected, not a leak past the Balanced cap. The
payload readings are Chrome's `bytesReceived` / `bytesSent` counters over
roughly 1.2-1.6 seconds and exclude RTP, UDP, DTLS, and IP headers.

### How the impairment lab is built

`scripts/turn-relay.mjs` is a **test-only** TURN relay on `node-turn` (UDP,
static long-term credentials). It monkey-patches `dgram.Socket.prototype.send`
only for sockets bound inside the relay port range, where RTP is forwarded. A
local-only HTTP control endpoint (`127.0.0.1:3480/impair`) sets delay, jitter,
and loss at runtime. This shapes real relayed media inside the test process. It
does not patch the app, fake stats, or impair signaling/TURN control traffic.
The screenshot [`call-relay.png`](screenshots/call-relay.png) shows the live
Relay state and call-health panel.

This is deliberately a lab tool, not the production relay. It does not provide
TLS on 443, shared-secret coturn credentials, production-grade hardening, or
carrier-network realism. No Docker or coturn installation was available on
this Windows test host, and WSL was not usable from this environment, so the
production TURN path still needs a real coturn/VPS run. `node-turn` is old and
pulls deprecated dev-only transitive
packages; none of it is shipped in the browser bundle or backend runtime.

### Bundle budgets

Files are gzipped at the default Node zlib level and expressed in KiB
(1024 bytes). The gate is [scripts/budgets.mjs](../scripts/budgets.mjs); a
failed gate makes `npm run build` fail.

| Asset group | Budget | Measured | Result |
| --- | ---: | ---: | --- |
| Client JavaScript | 85 KiB | **80.77 KiB** (82,708 bytes gzip) | Pass |
| CSS | 15 KiB | **6.72 KiB** (6,879 bytes gzip) | Pass |
| JavaScript + CSS | 100 KiB | **87.49 KiB** | Pass |

The JS bundle is 268,702 raw bytes; CSS is 26,467 raw bytes. The build contains
one JS file and one CSS file, plus a 741-byte HTML file and a 407-byte SVG
favicon. There are no remote fonts, images, analytics, or runtime libraries
beyond React and React DOM. The browser loads nothing from a third-party origin.
The reliability slice added about 0.7 KiB gzip to the JS bundle.

### Expected payload at the caps

Payload only, one direction, ignoring DTX savings and protocol overhead:

| Profile | Cap | 1 minute | 5 minutes | 30 minutes |
| --- | ---: | ---: | ---: | ---: |
| Eco | 16 kbps | 0.12 MB | 0.60 MB | 3.60 MB |
| Balanced | 28 kbps | 0.21 MB | 1.05 MB | 6.30 MB |
| Clear | 40 kbps | 0.30 MB | 1.50 MB | 9.00 MB |

Actual use is normally lower than the cap because Opus uses DTX and congestion
control can pick a lower rate. RTP/UDP/DTLS overhead is additional. A more
realistic per-minute number needs a real-device network lab, not these fake
audio measurements.

### Resource-release evidence

The E2E test keeps references to every browser `RTCPeerConnection`,
`MediaStreamTrack`, and `WebSocket` created by the instrumented page. After
each hang-up it asserts all are closed/ended. That is evidence for explicit
teardown. It is not a heap measurement. No Web Audio nodes, recording buffers,
or stat history arrays exist by design; the only retained stats object holds
the counters for the next delta.

## Budget rules for future milestones

- Do not raise a budget without an ADR explaining the product value and what
  was traded away. Prefer removing runtime weight over moving the line.
- Measure payload from Chrome stats **and** from an OS/network counter in the
  field network lab; overhead matters.
- Add a browser/device entry only after the scenario passes there.
- Keep `npm run verify` dependency-light and fast; keep Chrome/TURN checks in
  `test:e2e` or CI.
- Any new timer, socket, media track, session seat, or worker needs a matching
  teardown path and a test when practical.
- A test relay passing is not evidence that production coturn works. Both
  layers need their own checks.

## Not yet verified - read before making a field claim

- **Production coturn:** no real TLS/443 coturn instance with HMAC REST
  credentials has been run against appCall yet. The local UDP `node-turn` relay
  proves the app's relay-only ICE configuration, credential delivery, TURN
  candidate selection, and real RTP over a relay. It does not prove coturn
  configuration, certificate setup, firewall traversal, or cross-network
  reachability.
- **Carrier/CGNAT and NAT diversity:** no phone on Wi-Fi vs LTE/5G, symmetric
  NAT, corporate firewall, or VPN test has run. Direct calls on local loopback
  and local forced-relay calls are the only evidence so far.
- **Real network shaping and handover:** the adaptive policy has been exercised
  under synthetic relay-port delay/jitter/loss. There is no bandwidth-ceiling
  test, blackhole, burst loss, OS-level `tc netem` run, Wi-Fi -> cellular
  handover, or real ICE candidate change yet. The ICE restart itself is still
  injected at the browser state boundary.
- **Quality scoring and success rate:** the lab records RTT, profile,
  connection state, and payload bytes for one impairment condition. It does
  not compute MOS/PESQ/POLQA or a multi-run call-success-rate table yet.
- **Device/browser breadth:** Safari, Firefox, Edge, iOS Safari, or Android
  Chrome on real phones. Only installed Chrome 159 on Windows was exercised.
- **Low-end-device memory/battery/CPU**, background tabs, screen lock, headset
  routing, real-microphone echo, or a multi-hour soak.
- **Accessibility audit** with screen readers and keyboard-only real use.
  Labels, focus styling, reduced-motion CSS, and live regions are implemented,
  but not independently audited.
- **Load/capacity and abuse:** room cap, message size, rate limiting, token
  matching, and heartbeat/grace cleanup exist; per-IP/account abuse controls
  and load tests do not.
- **Security review.** Input validation, origin policy, CSP, and a private
  resume token exist; public deployment still needs independent review and an
  incident/abuse plan.

The next highest-risk checks are a **coturn VPS with forced TLS relay from two
real networks**, a repeated poor-network matrix (multiple loss/latency/jitter
levels with a recorded success rate), and audio-quality scoring. Those belong
to Milestone 2 in the [roadmap](02-roadmap.md).
