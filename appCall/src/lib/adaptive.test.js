import { describe, expect, test } from 'bun:test';
import {
  POLICY,
  PROFILES,
  classifySample,
  createAdaptationState,
  estimatedPayloadMb,
  networkQuality,
  nextAdaptation,
} from './adaptive.js';

const good = { lossPct: 0.2, rttMs: 90, jitterMs: 12, availableKbps: 220 };
const fair = { lossPct: 4, rttMs: 240, jitterMs: 40, availableKbps: 70 };
const poor = { lossPct: 11, rttMs: 120, jitterMs: 20, availableKbps: 200 };

function feed(state, sample, times) {
  let current = state;
  let last;
  for (let index = 0; index < times; index += 1) {
    last = nextAdaptation(current, sample);
    current = last.state;
  }
  return { state: current, last };
}

describe('sample classification', () => {
  test('missing metrics are unknown, not healthy', () => {
    expect(classifySample(null)).toBe('unknown');
    expect(classifySample({})).toBe('unknown');
    expect(classifySample({ lossPct: null, rttMs: null, jitterMs: null, availableKbps: null })).toBe(
      'unknown',
    );
    expect(networkQuality({})).toBe('measuring');
  });

  test('each poor threshold degrades without requiring other metrics', () => {
    expect(classifySample({ lossPct: POLICY.poorLossPct })).toBe('poor');
    expect(classifySample({ rttMs: POLICY.poorRttMs })).toBe('poor');
    expect(classifySample({ jitterMs: POLICY.poorJitterMs })).toBe('poor');
    expect(classifySample({ availableKbps: POLICY.poorAvailableKbps - 1 })).toBe('poor');
  });

  test('healthy samples are distinguished from merely acceptable ones', () => {
    expect(classifySample(good)).toBe('good');
    expect(networkQuality(good)).toBe('excellent');
    expect(networkQuality({ ...good, rttMs: 190 })).toBe('good');
    expect(networkQuality(fair)).toBe('fair');
    expect(networkQuality(poor)).toBe('poor');
    // Unknown available bandwidth must not prevent an otherwise healthy label.
    expect(networkQuality({ ...good, availableKbps: null })).toBe('excellent');
  });
});

describe('hysteresis', () => {
  test('steps down only after two consecutive poor samples', () => {
    let state = createAdaptationState();
    let result = nextAdaptation(state, poor);
    expect(result.changed).toBe(false);
    expect(result.state.profile).toBe('balanced');
    expect(result.state.badStreak).toBe(1);
    result = nextAdaptation(result.state, poor);
    expect(result.changed).toBe(true);
    expect(result.direction).toBe('down');
    expect(result.state.profile).toBe('eco');
    expect(result.state.badStreak).toBe(0);
    // The policy clamps at eco, even under sustained poor samples.
    const bottom = feed(result.state, poor, 10);
    expect(bottom.state.profile).toBe('eco');
    expect(bottom.last.changed).toBe(false);
  });

  test('a fair sample breaks a poor streak, while an unknown sample is ignored', () => {
    let state = nextAdaptation(createAdaptationState(), poor).state;
    state = nextAdaptation(state, fair).state;
    expect(state.profile).toBe('balanced');
    expect(state.badStreak).toBe(0);
    state = nextAdaptation(state, poor).state;
    state = nextAdaptation(state, {}).state;
    expect(state.profile).toBe('balanced');
    expect(state.badStreak).toBe(1);
  });

  test('only one poor sample after a fair break has no effect', () => {
    let state = nextAdaptation(createAdaptationState(), poor).state;
    state = nextAdaptation(state, fair).state;
    state = nextAdaptation(state, poor).state;
    expect(state.profile).toBe('balanced');
    expect(state.badStreak).toBe(1);
  });

  test('recovery from eco needs five good samples, then eight more for clear', () => {
    let state = createAdaptationState('eco');
    let step = feed(state, good, POLICY.ecoToBalancedAfterGood - 1);
    expect(step.state.profile).toBe('eco');
    expect(step.state.goodStreak).toBe(4);
    step = nextAdaptation(step.state, good);
    expect(step.changed).toBe(true);
    expect(step.direction).toBe('up');
    expect(step.state.profile).toBe('balanced');
    expect(step.state.goodStreak).toBe(0);

    state = step.state;
    step = feed(state, good, POLICY.balancedToClearAfterGood - 1);
    expect(step.state.profile).toBe('balanced');
    expect(step.state.goodStreak).toBe(7);
    step = nextAdaptation(step.state, good);
    expect(step.changed).toBe(true);
    expect(step.state.profile).toBe('clear');
    expect(step.state.goodStreak).toBe(0);

    // Clear has no higher profile and remains stable.
    const top = feed(step.state, good, 20);
    expect(top.state.profile).toBe('clear');
    expect(top.last.changed).toBe(false);
  });

  test('a single poor sample after a long good run prevents an upgrade until the streak resets', () => {
    let step = feed(createAdaptationState('eco'), good, 4);
    step = nextAdaptation(step.state, poor);
    expect(step.state.profile).toBe('eco');
    expect(step.state.goodStreak).toBe(0);
    expect(step.state.badStreak).toBe(1);
    step = nextAdaptation(step.state, good);
    expect(step.state.profile).toBe('eco');
    expect(step.state.goodStreak).toBe(1);
  });

  test('invalid input state falls back to balanced', () => {
    expect(createAdaptationState('turbo')).toEqual({
      profile: 'balanced',
      goodStreak: 0,
      badStreak: 0,
    });
    const result = nextAdaptation({ profile: 'turbo', goodStreak: -4, badStreak: -4 }, good);
    expect(result.state).toEqual({ profile: 'balanced', goodStreak: 1, badStreak: 0 });
  });
});

test('profile ceilings and payload estimates stay explicit', () => {
  expect(PROFILES.eco.maxBitrateKbps).toBe(16);
  expect(PROFILES.balanced.maxBitrateKbps).toBe(28);
  expect(PROFILES.clear.maxBitrateKbps).toBe(40);
  // 28 kbps * 5 minutes / 8 bits per byte / 1000 = 1.05 MB payload.
  expect(estimatedPayloadMb('balanced', 5)).toBeCloseTo(1.05, 5);
  expect(estimatedPayloadMb('eco', 5)).toBeLessThan(estimatedPayloadMb('clear', 5));
});
