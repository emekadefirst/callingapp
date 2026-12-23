# ADR 0001: WebRTC peer-to-peer first, signaling only

- **Status:** accepted for Milestone 1
- **Date:** 2026-12-23

## Context

appCall's first job is a private one-to-one voice call that uses little data,
CPU, and memory. We need a clear path from two browsers to encrypted audio
without building a media stack from scratch or making every call pay for a
server hop.

Options considered:

1. **WebRTC peer-to-peer with a small signaling service.** Native Opus,
   congestion control, DTLS-SRTP, echo cancellation, jitter handling, and loss
   concealment come from the browser. TURN handles restrictive networks.
2. **Relay audio through our own WebSocket server.** Simple to reason about and
   always server-mediated, but high latency and bandwidth cost, loses native
   congestion control, and makes the server a large part of every call.
3. **Adopt a third-party calling SDK/server.** Fastest to a feature, but pulls
   in a runtime dependency and a vendor or infrastructure decision before we
   know our requirements.
4. **Native codecs and transport from scratch.** Maximum control, far too much
   risk for the value at this stage.

## Decision

Use browser-native WebRTC with a minimal Bun WebSocket signaling service for
one-to-one audio. The first usable slice is audio-only. The server relays SDP
and ICE only; media is peer-to-peer unless TURN is needed. TURN is configurable
and can receive short-lived REST credentials.

The UI-free call engine owns one `RTCPeerConnection`, one local audio stream,
one remote audio stream, and one signaling socket. The server never sees or
decodes media.

## Consequences

- Positive: low server bandwidth, native voice quality, built-in encryption and
  congestion control, low client complexity, works in modern browsers.
- Negative: NAT traversal needs STUN/TURN; some networks require TURN, which
  costs bandwidth. Signaling is still a dependency for setup and recovery.
- Positive: a TURN outage does not break direct calls; a signaling restart is
  survivable because media can continue independently and rooms are rebuilt.
- Negative: a pure relay is still encrypted end to end, but TURN bandwidth is
  billed and availability becomes an operational requirement.
- This decision is only for one-to-one. Group calls need an SFU and a separate
  ADR; mesh is not the default scaling answer.
