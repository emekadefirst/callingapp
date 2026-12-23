# appCall roadmap

_Status: living plan, last reviewed 2026-12-23_

The roadmap is ordered by risk, not by visual polish. Each milestone must leave
behind a runnable artifact, evidence, and an updated progress log.

## M0 - Foundation

**Status:** complete, 2026-12-23.

**Goal:** agree on the bar and record the architecture before code accumulates.

- Product brief with measurable targets.
- Architecture, failure model, scope boundaries, and ADRs.
- Shared protocol vocabulary and test strategy.

**Exit:** a new contributor can explain the one-to-one call path and name what
is intentionally out of scope.

## M1 - One-to-one voice core

**Status:** working locally, verified on 2026-12-23. Field validation (real
TURN, shaped networks, device matrix) remains in M2 before calling it
production-ready. A post-M1 reliability slice has since added resumable
signaling seats (pure resume without renegotiation), forced TURN relay mode, and
a local relay impairment lab; see the progress log and ADRs 0005-0006.

**Goal:** two people in two browsers can hold a real conversation and recover
from ordinary connection interruptions.

- Microphone preflight on explicit user action.
- Create/join by room code or link; two-person cap; copy invite.
- WSS signaling with validated messages, heartbeats, and cleanup.
- WebRTC Opus audio with DTX and configurable STUN/TURN.
- Signaling reconnect, ICE restart, clear failure/recovery states.
- Sender bitrate profiles with stats-driven, hysteretic adaptation.
- Lobby, waiting, connected, reconnecting, ended states; mute and hang up.
- In-call diagnostics (quality, profile, RTT, loss, jitter, ICE path).
- Automated backend and policy tests, plus a real two-browser E2E check.
- Build size and data-use measurements recorded.

**Exit:** verification passes locally; two browser contexts connect with real
or synthetic audio; the bundle and profiles are inside budget; docs list the
remaining production gaps.

## M2 - Field-ready beta

**Status:** in progress. Local reliability slice delivered 2026-12-23:
resumable signaling seats, relay-only TURN test, and relay-port delay/jitter/
loss with measured adaptive degrade and recovery. Still open: real coturn
(TLS/443 + HMAC), real handsets/networks, OS-level shaping and handover, a
multi-condition success-rate/quality matrix, and hardening.

**Goal:** be confident enough to invite real external users.

- Deploy checklist: TLS/WSS, TURN with short-lived credentials, multi-region
  edge, health and alerting, privacy-respecting operational logs.
- Signed or authenticated invites; abuse limits; origin allow-list; security
  headers and CSP. Decide whether rooms need a password/approval step.
- Network lab: packet loss, jitter, bandwidth ceiling, latency, blackholing,
  Wi-Fi to cellular handover; record recovery times.
- Browser/device matrix (current Chrome, Edge, Firefox, Safari; Android and iOS).
- Background tab/audio behavior, screen wake lock, headset route changes.
- Performance budgets measured on a low-end reference device; memory profiling.
- Product polish: ringtone/lifecycle events, incoming call UX, reconnect
  affordances, support diagnostics.

**Exit:** target matrix and failure scenarios pass with recorded evidence;
privacy/security review has no open release blockers.

## M3 - Group calls

**Goal:** three or more participants without melting laptops and uplinks.

- Choose an SFU approach through a new ADR (self-hosted vs managed).
- Keep the room/signaling contract; move media negotiation to the SFU's
  client protocol.
- Participants, mute state, active speaker, explicit leave reasons.
- Capacity and bandwidth budgets per participant; SFU bandwidth planning.

**Exit:** a small group call runs through the SFU under the agreed cost and
quality budgets.

## M4 - Native embedding and background ringing

**Goal:** make appCall feel like part of a host product, not a web page.

- Stabilize an embeddable core API and event callbacks.
- Native shells (Capacitor or platform-native—decide with data), push
  notifications, CallKit/ConnectionService, audio focus/interruptions.
- Offline/retry UX for ringing; app lifecycle and permissions on real devices.
- Deep links and host-app identity handoff.

**Exit:** a host app can start and receive a call through the same core; a
locked/background phone can be woken by a real incoming call.

## M5 - Richer media

**Goal:** add video and screen sharing only after audio quality and reliability
are boring.

- Simulcast/SVC, codec preference, frame-rate and resolution roll-off.
- Camera and screen-share permissions, preview, device switching.
- Separate bitrate budgets for clear/balanced/eco; thermal and battery limits.

## Cross-cutting backlog

- Observability: anonymous, opt-in call-quality summaries (never audio).
- Documentation: runbooks, changelog, contributor guide.
- Release engineering: CI matrix, reproducible builds, versioned static assets.
- Accessibility audit with real assistive technology.
- Data retention and privacy review.

## Current risks

| Risk | Impact | Mitigation now | Open work |
| --- | --- | --- | --- |
| No TURN configured by default | Calls fail on symmetric NAT, some cellular/corporate networks | `/api/ice` supports TURN, including shared-secret credentials | Provision a real TURN service and test mobile/corporate paths |
| Signaling is in-memory and single-process | Restart empties rooms; horizontal scaling breaks | Room state is disposable and clients reconnect | Room affinity, production deployment tests |
| No accounts/contact model | No ringing, presence, history, or social trust | Unpredictable invite links | Decide host identity integration in M2 |
| Browser power/background behavior varies | Calls may pause on some mobile browsers | Native WebRTC path is efficient | Device matrix and native shells |
| Adaptive thresholds tuned on paper only | Could over- or under-react | Hysteresis and conservative defaults | Network lab and field data |
| React bundle may dominate footprint | Larger download than a vanilla client | One existing framework, no extra runtime libraries | Measure, then consider preact/compat or a vanilla client if over budget |
| Metric "works on all networks" is unbounded | False confidence | Explicit failure model and target matrix | Turn product claim into testable SLOs |

## Definition of done for any milestone

1. Behavior is implemented and exercised, not only described.
2. Automated checks pass and manual checks are recorded.
3. Measurements or evidence are written down.
4. New decisions and tradeoffs update the ADRs or architecture.
5. The progress log names the next risk, not just the next feature.
