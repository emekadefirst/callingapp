# appCall product brief

_Status: working draft, 2026-12-23_

## The problem

Voice calling inside an app is usually either heavy (a large SDK and a lot of
state) or fragile (a call that dies when the network changes or a WebSocket
blips). People expect the opposite: tap call, hear the other person, keep
hearing them when the connection gets worse, and pay as little as possible in
battery, memory, and mobile data.

## What we are building

**appCall is a lightweight, resilient, in-app voice calling capability.** The
first shippable form is a browser app that can place a private one-to-one voice
call. It should feel closer to the calling experiences people already trust
(WhatsApp, Snapchat, Bolt) than to a demo video-conferencing page.

The product promise:

> A clear call that starts quickly, uses little data and memory, and recovers
> from weak or changing networks without making the caller start over.

**From-scratch boundary.** We own signaling, session reliability, NAT/TURN
configuration and deployment, adaptive policy, client lifecycle, recovery UX,
and the evidence that proves it. WebRTC is the open media engine (Opus, ICE,
DTLS-SRTP, jitter buffer, echo cancellation, congestion control). We do not
reimplement codecs or transport. The full decision is in
[ADR 0006](adr/0006-webrtc-is-the-media-engine.md).

## Who it is for

1. **The caller** on a mid-range phone or laptop, possibly on a slow or unstable
   connection, who wants a conversation without creating an account or
   installing an app.
2. **The product team embedding it**, who needs a small integration surface and
   a predictable cost and security story.

## What "good" means

These are targets and budgets, not measured guarantees. Measurements are
recorded in [testing and budgets](04-testing-and-budgets.md).

| Dimension | Target for the first usable release |
| --- | --- |
| Time to call | A second participant who is already admitted is connected with audio in progress within 2 seconds on a healthy broadband connection. |
| Data use | Voice only, mono, Opus, DTX enabled. Sender caps of 40 / 28 / 16 kbps for clear / balanced / eco. No video track is created during an audio-only call. |
| Control | The app chooses an initial balanced profile and moves between profiles with hysteresis, not on every noisy sample. |
| Durability | Signaling reconnects with capped exponential backoff and a 20-second held-seat grace; a pure resume must not renegotiate healthy media. A failed media path triggers an in-place ICE restart, either locally or via the peer. A short network interruption should not end the call. |
| Memory | Media stays inside the browser's native WebRTC pipeline: no Web Audio graph, no sample buffers, no recording, no unbounded stat history. Ending a call releases tracks, the peer connection, the socket, timers, and event listeners. |
| Footprint | No runtime UI or calling SDK dependency beyond React. No remote fonts, scripts, images, or analytics in the shipping page. Initial JS budget: 85 KiB gzip; CSS budget: 15 KiB gzip. |
| Trust | Microphone access is requested only after an explicit start/join action. Media is encrypted in transit by WebRTC (DTLS-SRTP). The app never records or uploads call audio. Signaling metadata stays on our server; media goes peer-to-peer unless the operator configures TURN. |
| Accessibility | The whole call flow works from the keyboard, has visible focus and text labels, respects reduced motion, and does not rely on color alone to communicate call state. |

## Scope

### In the first usable release

- Browser-to-browser, one-to-one voice.
- Create a room and share its link/code; join a room by link or code.
- Lobby, waiting room, connected call, mute, hang up, copy invite.
- Visible connection quality, a reconnect state, and an optional diagnostics panel.
- A minimal signaling backend, configurable STUN/TURN, and a single-port
  production-style local run.
- Automated tests for signaling, adaptation policy, and two-browser happy path.
- Living documentation of decisions, operations, and measured progress.

### Explicitly not in the first usable release

- Group calls. They need a different media topology, likely an SFU.
- Accounts, contact discovery, presence, ringing/push notifications, call
  history, voicemail, or PSTN dial-in.
- Native iOS/Android shells, background/killed-app wake-up, CallKit, or
  Android ConnectionService.
- Video, screen sharing, recording, transcription, noise suppression models, or
  virtual backgrounds.
- Payments, moderation, or enterprise administration.
- A promise of connectivity when there is no usable network path at all. The
  goal is graceful degradation and recovery, not magic.

## Product principles

1. **One tap, then a conversation.** No setup wizard or device dashboard before
   the call. Advanced details stay out of the way.
2. **Degrade quality before losing the call.** A little more latency or less
   fidelity is better than a dropped sentence.
3. **Calm interfaces during failure.** Say what is happening ("Reconnecting"),
   keep the controls stable, and never imply that a dead call is live.
4. **Spend bytes and memory on purpose.** Native browser media, fixed-size
   state, no speculative features on the hot path.
5. **Be honest about limits.** "Works on all networks" is not testable; specific
   loss, latency, and recovery targets are.
6. **Document the journey.** Every milestone leaves behind what changed, how it
   was verified, what it cost, and what remains uncertain.

## Assumptions to confirm with the product owner

- The first client is the browser; native shells come after the call core is
  proven.
- One-to-one voice is the right first slice; group/video are later milestones.
- The room link is the invite. There is no account system yet.
- A self-hosted STUN/TURN deployment is acceptable for production; public STUN
  defaults are for local development and evaluation only.
- "In-app" means this repository becomes the call capability that a host app
  can embed. A host-app SDK boundary is designed later, once the browser core
  is stable.

## Success questions for the first milestone

- Can two people on two browsers exchange real audio without an account?
- If the signaling connection drops, do they rejoin automatically without
  reloading?
- If the media path fails, does the app attempt an ICE restart?
- Does a bad network sample lower the sender cap, with hysteresis, and does a
  healthy one raise it again?
- How large is the client bundle and what does a call cost in data?
- What is still missing before this can be called a field-ready WhatsApp-class
  calling feature?
