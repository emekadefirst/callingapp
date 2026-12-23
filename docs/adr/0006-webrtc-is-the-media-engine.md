# ADR 0006: What "from scratch" means - own the system, use WebRTC as the engine

- **Status:** accepted, 2026-12-23
- **Refines:** ADR 0001

## Context

"Build a calling app from scratch" can mean writing RTP, a codec, echo
cancellation, a jitter buffer, and congestion control ourselves. That would
take months, need a deep audio/DSP team, and would almost certainly sound worse
and fail more often than the mature browser implementation. The product goal
is an engineering showpiece that stays reliable on poor networks, not a codec
research project.

WebRTC is an open browser standard and engine, not a third-party calling
service. It already supplies the hard media primitives. The differentiated
work is the system around it: signaling and session reliability, network-path
configuration, adaptive policy, least-cost behavior, recovery UX, deployment,
and evidence under adverse conditions.

## Decision

**We build and own:**

- The signaling protocol and Bun/TypeScript signaling server, including room
  membership, resumable seats, epochs/offerer selection, validation, rate
  limits, heartbeats, and session recovery.
- The client call engine, signaling reconnect state machine, reset/ICE-restart
  orchestration, retry policy, teardown, and diagnostics.
- The adaptive sender-profile policy (Eco 16 / Balanced 28 / Clear 40 kbps),
  statistics extraction, hysteresis, and quality labeling.
- The UI, invite/room capability, in-app call health, accessibility, and
  failure copy.
- Deployment, CSP/origin policy, STUN/TURN configuration, short-lived TURN
  credential derivation, and the poor-network test lab.

**We use as the standard engine:**

- WebRTC `RTCPeerConnection` for ICE, DTLS-SRTP, SRTP, RTCP, and native
  congestion control.
- Opus for encoding/decoding, with the browser's jitter buffer, packet-loss
  concealment, echo cancellation, automatic gain control, noise suppression,
  and in-band FEC; DTX is requested through sender parameters with a guarded
  fallback.
- A local TURN-compatible relay (`node-turn`, dev-only) for automated tests of
  relay traffic and relay-port impairment. Production uses an independently
  hosted **coturn**; no managed calling SDK or media cloud is required.

**We do not build now:** codecs, echo cancellation, jitter buffers, SRTP, ICE
agents, congestion control, or an SFU for group calls. Replacing any of these
piece by piece later (for example a custom adaptive controller or jitter
buffer) requires its own ADR, measurements, and a rollback path.

## Consequences

- **Positive:** the project focuses its engineering on the parts that make
  this call product reliable and measurable—reconnect semantics, relay paths,
  bitrate stewardship, and user states—without owning a media stack.
- **Positive:** we avoid a third-party calling vendor between users. Our
  signaling process, our TURN deployment, our client, and the browser engine
  are the system. No runtime SDK dependency was added.
- **Positive:** native Opus/WebRTC gives a strong baseline for loss, latency,
  and echo with a tiny bundle.
- **Negative:** behavior is bounded by each browser's WebRTC implementation.
  Stats fields, autoplay, background policy, DTX parameter support, and codec
  handling differ and must be verified in the device matrix.
- **Negative:** `node-turn` is a test-only legacy relay and does not replace
  coturn TLS/443, shared-secret REST credentials, or production hardening. Its
  transitive dev dependencies are not shipped; do not promote it to runtime.
- **Negative:** group calling still needs a media topology decision (likely an
  SFU) and is explicitly outside this 1:1 engine boundary.

## Claims this lets us make

We can truthfully say appCall has its own signaling/session layer and adaptive
reliability logic, uses the open WebRTC standard for media, never routes audio
through the signaling service, and can force relay through TURN. We cannot yet
say it has been proven on carrier networks or that its audio is indistinguishable
from WhatsApp; those require the field evidence tracked in the
[roadmap](../02-roadmap.md).
