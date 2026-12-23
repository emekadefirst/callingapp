import { describe, expect, test } from 'bun:test';
import { buildInviteUrl, readInviteRoom } from './invite.js';
import { formatDuration, initials, toneFor } from './format.js';
import { mediaErrorMessage } from './media-errors.js';

describe('invite links', () => {
  test('replace other query state and keep only the room capability', () => {
    expect(
      buildInviteUrl('ABCD-2345 EFGH', { href: 'https://call.test/join?utm_source=test#frag' }),
    ).toBe('https://call.test/join?room=abcd2345efgh');
  });

  test('read pasted formatting and ignore unrelated parameters', () => {
    expect(readInviteRoom({ search: '?foo=1&room=ABCD-2345%20EFGH' })).toBe('abcd2345efgh');
    expect(readInviteRoom({ search: '?room=nope' })).toBe('nope');
    expect(readInviteRoom({ search: '?room=abcd2345efghzzzz' })).toBe('abcd2345efgh');
    expect(readInviteRoom({ search: '' })).toBe('');
  });
});

describe('display helpers', () => {
  test('initials handle one or two words and missing names', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('  sam   river  ')).toBe('SR');
    expect(initials('Prince')).toBe('P');
    expect(initials('')).toBe('?');
  });

  test('duration stays readable across minute and hour boundaries', () => {
    expect(formatDuration(-5)).toBe('00:00');
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(65)).toBe('01:05');
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(Number.NaN)).toBe('00:00');
  });

  test('avatar tone is stable and bounded', () => {
    expect(toneFor('Ada')).toBe(toneFor('Ada'));
    expect(toneFor('Ada')).toMatch(/^tone-[0-4]$/);
    expect(toneFor('')).toMatch(/^tone-[0-4]$/);
  });
});

test('microphone errors map to actionable user copy', () => {
  expect(mediaErrorMessage({ name: 'NotAllowedError' })).toContain('Allow it');
  expect(mediaErrorMessage({ name: 'NotFoundError' })).toContain('No microphone');
  expect(mediaErrorMessage({ name: 'NotReadableError' })).toContain('busy in another app');
  expect(mediaErrorMessage({ name: 'SomethingNew' })).toContain('could not start');
  expect(mediaErrorMessage(null)).toContain('could not start');
});
