/**
 * Pure adaptive-audio policy. The call engine measures and applies; everything
 * in this file is deterministic so weak-network behavior can be tested without
 * a real weak network.
 */

export const SAMPLE_INTERVAL_MS = 1500;
export const DEFAULT_PROFILE = 'balanced';

export const PROFILES = Object.freeze({
  eco: Object.freeze({
    id: 'eco',
    label: 'Eco',
    maxBitrateKbps: 16,
    summary: 'Uses the least data to keep voice moving.',
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: 'Balanced',
    maxBitrateKbps: 28,
    summary: 'The starting point for a new connection.',
  }),
  clear: Object.freeze({
    id: 'clear',
    label: 'Clear',
    maxBitrateKbps: 40,
    summary: 'The highest voice ceiling on a healthy path.',
  }),
});

export const PROFILE_ORDER = Object.freeze(['eco', 'balanced', 'clear']);

export const POLICY = Object.freeze({
  downAfterPoor: 2,
  ecoToBalancedAfterGood: 5,
  balancedToClearAfterGood: 8,
  poorLossPct: 8,
  poorRttMs: 500,
  poorJitterMs: 80,
  poorAvailableKbps: 24,
  fairLossPct: 3,
  fairRttMs: 300,
  fairJitterMs: 50,
  fairAvailableKbps: 56,
});

function metric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** @returns {'good'|'fair'|'poor'|'unknown'} */
export function classifySample(sample) {
  if (!sample) return 'unknown';
  const loss = metric(sample.lossPct);
  const rtt = metric(sample.rttMs);
  const jitter = metric(sample.jitterMs);
  const available = metric(sample.availableKbps);
  if (loss === null && rtt === null && jitter === null && available === null) return 'unknown';

  if (
    (loss !== null && loss >= POLICY.poorLossPct) ||
    (rtt !== null && rtt >= POLICY.poorRttMs) ||
    (jitter !== null && jitter >= POLICY.poorJitterMs) ||
    (available !== null && available < POLICY.poorAvailableKbps)
  ) {
    return 'poor';
  }
  if (
    (loss !== null && loss >= POLICY.fairLossPct) ||
    (rtt !== null && rtt >= POLICY.fairRttMs) ||
    (jitter !== null && jitter >= POLICY.fairJitterMs) ||
    (available !== null && available < POLICY.fairAvailableKbps)
  ) {
    return 'fair';
  }
  return 'good';
}

/** @returns {'measuring'|'excellent'|'good'|'fair'|'poor'} */
export function networkQuality(sample) {
  const classification = classifySample(sample);
  if (classification === 'unknown') return 'measuring';
  if (classification === 'poor') return 'poor';
  if (classification === 'fair') return 'fair';
  const loss = metric(sample.lossPct) ?? 0;
  const rtt = metric(sample.rttMs) ?? 0;
  const jitter = metric(sample.jitterMs) ?? 0;
  const available = metric(sample.availableKbps);
  if (loss <= 1 && rtt <= 150 && jitter <= 25 && (available === null || available >= 100)) {
    return 'excellent';
  }
  return 'good';
}

function normalizeProfile(profile) {
  return Object.hasOwn(PROFILES, profile) ? profile : DEFAULT_PROFILE;
}

export function createAdaptationState(profile = DEFAULT_PROFILE) {
  return { profile: normalizeProfile(profile), goodStreak: 0, badStreak: 0 };
}

/**
 * Advance the hysteresis state machine by one sample.
 * - Two consecutive poor samples step the cap down one profile.
 * - Good samples never erase a bad run until the profile changes or a fair
 *   sample breaks the run.
 * - Eco -> balanced needs 5 consecutive good samples.
 * - Balanced -> clear needs 8 consecutive good samples.
 *
 * @returns {{ state: {profile: string, goodStreak: number, badStreak: number}, changed: boolean, direction: 'up'|'down'|null, classification: string }}
 */
export function nextAdaptation(state, sample) {
  const current = {
    profile: normalizeProfile(state?.profile),
    goodStreak: Math.max(0, state?.goodStreak ?? 0),
    badStreak: Math.max(0, state?.badStreak ?? 0),
  };
  const classification = classifySample(sample);

  if (classification === 'unknown') {
    return { state: current, changed: false, direction: null, classification };
  }

  if (classification === 'fair') {
    return {
      state: { ...current, goodStreak: 0, badStreak: 0 },
      changed: false,
      direction: null,
      classification,
    };
  }

  if (classification === 'poor') {
    const badStreak = current.badStreak + 1;
    const index = PROFILE_ORDER.indexOf(current.profile);
    if (badStreak >= POLICY.downAfterPoor && index > 0) {
      return {
        state: {
          profile: PROFILE_ORDER[index - 1],
          goodStreak: 0,
          badStreak: 0,
        },
        changed: true,
        direction: 'down',
        classification,
      };
    }
    return {
      state: { ...current, goodStreak: 0, badStreak },
      changed: false,
      direction: null,
      classification,
    };
  }

  // Good sample.
  const goodStreak = current.goodStreak + 1;
  const index = PROFILE_ORDER.indexOf(current.profile);
  const threshold =
    current.profile === 'eco'
      ? POLICY.ecoToBalancedAfterGood
      : current.profile === 'balanced'
        ? POLICY.balancedToClearAfterGood
        : Number.POSITIVE_INFINITY;

  if (goodStreak >= threshold && index < PROFILE_ORDER.length - 1) {
    return {
      state: {
        profile: PROFILE_ORDER[index + 1],
        goodStreak: 0,
        badStreak: 0,
      },
      changed: true,
      direction: 'up',
      classification,
    };
  }
  return {
    state: { ...current, goodStreak, badStreak: 0 },
    changed: false,
    direction: null,
    classification,
  };
}

/**
 * Rough payload-only data estimate for the sender cap over `minutes` in one
 * direction, in MB (decimal). Real usage adds RTP/DTLS/UDP overhead and is
 * normally below the cap because Opus uses DTX and the cap is a ceiling.
 */
export function estimatedPayloadMb(profile, minutes) {
  const entry = PROFILES[normalizeProfile(profile)];
  return (entry.maxBitrateKbps * 60 * minutes) / 8 / 1000;
}
