# ADR 0003: Three sender caps with hysteretic, stats-driven adaptation

- **Status:** accepted for Milestone 1, thresholds to be validated
- **Date:** 2026-12-23

## Context

Mobile users move between excellent Wi-Fi and congested or distant cellular
links during one call. WebRTC already adapts bitrate via congestion control,
but an application-level cap can make the tradeoff explicit, keep a call alive
on very thin links, and give the user an honest quality state. Reacting to
every noisy sample would cause audible pumping and metadata churn.

## Decision

Use three audio sender caps:

| Profile | Cap |
| --- | ---: |
| Clear | 40 kbps |
| Balanced (initial) | 28 kbps |
| Eco | 16 kbps |

Audio remains mono Opus with discontinuous transmission (DTX) and in-band
forward error correction. The codec, jitter buffer, echo cancellation, noise
suppression, automatic gain, and native congestion control remain the
browser's responsibility. We do not build a DSP chain or use Web Audio.

Every 1.5 seconds, compute one small snapshot from `getStats()`:
inbound delta loss fraction, outbound remote-reported loss fraction, RTT,
jitter, available outgoing bitrate (when present), and selected candidate pair
type. Classify the sample as good, fair, or poor. Step down one profile after
two consecutive poor samples. Step up only after a longer run of healthy
samples (five consecutive good samples to reach balanced, then eight more to
reach clear) and never while the last sample is not good. A fair sample resets
both streaks; an unknown sample is ignored without changing a streak. Clamp to
the profile table.

`RTCRtpSender.setParameters()` applies the cap, with a guarded fallback when a
browser cannot change the parameter mid-call. The policy is a pure function so
it can be unit-tested without a real network.

## Consequences

- Positive: low, predictable sender cost; explicit degraded state; no flapping
  under threshold noise; no audio processing in JavaScript.
- Positive: works with any WebRTC transport and can later drive video budgets
  separately.
- Negative: 16 kbps narrow-band-ish Opus will not sound like 40 kbps clear
  audio, especially with music or background noise. Voice intelligibility is the
  priority.
- Negative: browser stats differ and may lag. Thresholds are hypotheses until
  tested with shaped networks and real devices.
- A cap is not a priority guarantee; the browser's congestion control can go
  below the cap. We should not treat cap as measured throughput.
- In-band FEC and DTX are requested through sender parameters / standard Opus
  negotiation; exact behavior varies by browser and must be recorded in the
  device matrix.
