import { describe, expect, test } from 'bun:test';
import {
  RECONNECT_BASE_MS,
  RECONNECT_JITTER_MS,
  RECONNECT_MAX_MS,
  reconnectDelay,
} from './signaling-client.js';

describe('reconnectDelay', () => {
  test('starts at half a second and doubles per attempt with jitter', () => {
    expect(reconnectDelay(0, 0)).toBe(RECONNECT_BASE_MS);
    expect(reconnectDelay(0, 0.999999)).toBe(RECONNECT_BASE_MS + RECONNECT_JITTER_MS);
    expect(reconnectDelay(1, 0)).toBe(1000);
    expect(reconnectDelay(2, 0)).toBe(2000);
    expect(reconnectDelay(3, 0)).toBe(4000);
  });

  test('caps the exponential part at eight seconds, with bounded jitter above it', () => {
    expect(reconnectDelay(4, 0)).toBe(RECONNECT_MAX_MS);
    expect(reconnectDelay(50, 0.5)).toBeGreaterThanOrEqual(RECONNECT_MAX_MS);
    expect(reconnectDelay(50, 0.999)).toBeLessThanOrEqual(RECONNECT_MAX_MS + RECONNECT_JITTER_MS);
  });

  test('invalid attempts and random inputs remain bounded and non-negative', () => {
    expect(reconnectDelay(-4, 0)).toBe(RECONNECT_BASE_MS);
    expect(reconnectDelay(2, -1)).toBe(2000);
    expect(reconnectDelay(2, 5)).toBeLessThan(RECONNECT_MAX_MS + RECONNECT_JITTER_MS);
    expect(reconnectDelay(Number.NaN, Number.NaN)).toBeGreaterThanOrEqual(RECONNECT_BASE_MS);
  });
});
