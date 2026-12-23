/**
 * appCall signaling protocol, version 1.
 *
 * This module is deliberately dependency-free and runs in both Bun and the
 * browser. Both ends validate what they receive: the server against untrusted
 * clients and the client against a confused or compromised server.
 */

export const PROTOCOL_VERSION = 2;
export const MAX_PARTICIPANTS = 2;
export const MAX_NAME_LENGTH = 32;
export const ROOM_ID_LENGTH = 12;
export const MAX_SDP_LENGTH = 32 * 1024;
export const MAX_CANDIDATE_LENGTH = 2048;
export const MAX_MESSAGE_BYTES = 48 * 1024;

// No i, l, o, or 1: they are easy to confuse when a code is read aloud.
// 32 symbols; 12 characters therefore carry exactly 60 bits of entropy.
export const ROOM_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz023456789';
const ROOM_CODE_PATTERN = /^[a-hj-km-np-z02-9]{12}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const RESUME_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const ALLOWED_SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate']);
const ALLOWED_LEAVE_REASONS = new Set(['left', 'disconnected']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/**
 * Turn user-entered/pasted text into the canonical room-code form.
 * Returns an empty string when nothing plausible remains.
 */
export function normalizeRoomCode(value) {
  if (typeof value !== 'string') return '';
  return value.toLowerCase().replace(/[\s-]+/g, '').slice(0, ROOM_ID_LENGTH);
}

export function isValidRoomId(value) {
  return typeof value === 'string' && ROOM_CODE_PATTERN.test(value);
}

/** Hyphen groups are for display and reading aloud; the room key never has them. */
export function formatRoomCode(value) {
  const code = normalizeRoomCode(value);
  return code.match(/.{1,4}/g)?.join(' ') ?? '';
}

export function isValidClientId(value) {
  return typeof value === 'string' && CLIENT_ID_PATTERN.test(value);
}

/** A private bearer token sent only to the server, never relayed to the peer. */
export function isValidResumeToken(value) {
  return typeof value === 'string' && RESUME_TOKEN_PATTERN.test(value);
}

/**
 * Normalize a display name without letting control or bidi characters leak
 * into another participant's UI. Empty input is invalid rather than defaulted.
 */
export function normalizeName(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .normalize('NFKC')
    .replace(CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('').trim();
}

/**
 * Cryptographically random room code. A byte maps to one of 32 symbols with
 * no modulo bias because 256 is divisible by 32.
 */
export function generateRoomId(cryptoApi = globalThis.crypto) {
  if (!cryptoApi?.getRandomValues) {
    throw new Error('A cryptographically secure random source is required');
  }
  const bytes = cryptoApi.getRandomValues(new Uint8Array(ROOM_ID_LENGTH));
  let code = '';
  for (const byte of bytes) code += ROOM_ID_ALPHABET[byte & 31];
  return code;
}

function validPeer(value) {
  return (
    isRecord(value) &&
    isValidClientId(value.id) &&
    typeof value.name === 'string' &&
    normalizeName(value.name) === value.name &&
    value.name.length <= MAX_NAME_LENGTH &&
    (value.online === undefined || typeof value.online === 'boolean')
  );
}

function validateCandidate(value) {
  if (!isRecord(value)) return 'Invalid ICE candidate';
  if (
    !isPlainString(value.candidate, MAX_CANDIDATE_LENGTH) ||
    !value.candidate.startsWith('candidate:')
  ) {
    return 'Invalid ICE candidate payload';
  }
  if (value.sdpMid !== null && !isPlainString(value.sdpMid, 32)) {
    return 'Invalid ICE media id';
  }
  if (
    value.sdpMLineIndex !== null &&
    !(Number.isInteger(value.sdpMLineIndex) && value.sdpMLineIndex >= 0 && value.sdpMLineIndex <= 64)
  ) {
    return 'Invalid ICE media line';
  }
  if (value.usernameFragment != null && !isPlainString(value.usernameFragment, 128)) {
    return 'Invalid ICE username fragment';
  }
  return null;
}

/** Validate the `signal` nested in a relay message. Returns a reason or null. */
export function validateSignal(value) {
  if (!isRecord(value) || !ALLOWED_SIGNAL_TYPES.has(value.type)) {
    return 'Unsupported signal type';
  }
  if (value.type === 'offer' || value.type === 'answer') {
    if (
      !isPlainString(value.sdp, MAX_SDP_LENGTH) ||
      !value.sdp.startsWith('v=0') ||
      !value.sdp.includes('m=audio')
    ) {
      return 'Invalid session description';
    }
    if (value.reset != null && typeof value.reset !== 'boolean') {
      return 'Invalid session reset flag';
    }
    if (value.type === 'answer' && value.reset != null) {
      return 'Only an offer may reset a session';
    }
    return null;
  }
  return validateCandidate(value.candidate);
}

function canonicalSignal(value) {
  if (value.type === 'candidate') {
    return {
      type: 'candidate',
      candidate: {
        candidate: value.candidate.candidate,
        sdpMid: value.candidate.sdpMid ?? null,
        sdpMLineIndex: value.candidate.sdpMLineIndex ?? null,
        ...(value.candidate.usernameFragment != null
          ? { usernameFragment: value.candidate.usernameFragment }
          : {}),
      },
    };
  }
  return {
    type: value.type,
    sdp: value.sdp,
    ...(value.type === 'offer' && value.reset === true ? { reset: true } : {}),
  };
}

/**
 * Parse and validate one client -> server frame.
 * @returns {{ok: true, value: object} | {ok: false, code: string, message: string}}
 */
export function parseClientMessage(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'Messages must be text.' };
  }
  if (raw.length > MAX_MESSAGE_BYTES) {
    return { ok: false, code: 'MESSAGE_TOO_LARGE', message: 'Message is too large.' };
  }
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_JSON', message: 'Message is not valid JSON.' };
  }
  if (!isRecord(msg) || typeof msg.type !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'Message is not recognized.' };
  }

  switch (msg.type) {
    case 'join': {
      const roomId = normalizeRoomCode(msg.roomId);
      const name = normalizeName(msg.name);
      if (!isValidRoomId(roomId)) {
        return { ok: false, code: 'INVALID_ROOM', message: 'Room code is not valid.' };
      }
      if (!isValidClientId(msg.clientId)) {
        return { ok: false, code: 'INVALID_CLIENT', message: 'Client id is not valid.' };
      }
      if (!isValidResumeToken(msg.resumeToken)) {
        return { ok: false, code: 'INVALID_SESSION', message: 'Session token is not valid.' };
      }
      if (!name) {
        return { ok: false, code: 'INVALID_NAME', message: 'A display name is required.' };
      }
      return {
        ok: true,
        value: {
          type: 'join',
          roomId,
          clientId: msg.clientId,
          name,
          resumeToken: msg.resumeToken,
        },
      };
    }
    case 'signal': {
      const reason = validateSignal(msg.signal);
      if (reason) return { ok: false, code: 'INVALID_SIGNAL', message: reason };
      return { ok: true, value: { type: 'signal', signal: canonicalSignal(msg.signal) } };
    }
    case 'restart-request':
      return { ok: true, value: { type: 'restart-request' } };
    case 'leave':
      return { ok: true, value: { type: 'leave' } };
    case 'pong':
      return { ok: true, value: { type: 'pong' } };
    default:
      return { ok: false, code: 'UNKNOWN_TYPE', message: 'Message type is not supported.' };
  }
}

/**
 * Validate a server -> client frame. Returns the message when safe to handle,
 * otherwise null. Keeping this strict makes a buggy server a recoverable
 * `error` event instead of an exception inside the call loop.
 */
export function parseServerMessage(raw) {
  let msg;
  if (typeof raw === 'string') {
    if (raw.length > MAX_MESSAGE_BYTES + 1024) return null;
    try {
      msg = JSON.parse(raw);
    } catch {
      return null;
    }
  } else {
    msg = raw;
  }
  if (!isRecord(msg) || typeof msg.type !== 'string') return null;

  switch (msg.type) {
    case 'welcome':
      if (
        msg.protocol !== PROTOCOL_VERSION ||
        !validPeer(msg.you) ||
        !isValidRoomId(msg.roomId) ||
        !Array.isArray(msg.peers) ||
        msg.peers.length > MAX_PARTICIPANTS - 1 ||
        !msg.peers.every((peer) => validPeer(peer) && typeof peer.online === 'boolean') ||
        msg.maxParticipants !== MAX_PARTICIPANTS ||
        typeof msg.resumed !== 'boolean' ||
        typeof msg.pairChanged !== 'boolean' ||
        typeof msg.initiator !== 'boolean' ||
        !(Number.isInteger(msg.epoch) && msg.epoch >= 0) ||
        msg.you.id === msg.peers[0]?.id
      ) {
        return null;
      }
      return msg;
    case 'peer-joined':
      return validPeer(msg.peer) && typeof msg.initiator === 'boolean' ? msg : null;
    case 'peer-state':
      return validPeer(msg.peer) && typeof msg.peer.online === 'boolean' ? msg : null;
    case 'peer-left':
      return isValidClientId(msg.peerId) && ALLOWED_LEAVE_REASONS.has(msg.reason) ? msg : null;
    case 'signal':
      return isValidClientId(msg.from) && validateSignal(msg.signal) === null ? msg : null;
    case 'restart-request':
      return isValidClientId(msg.from) ? msg : null;
    case 'error':
      return isPlainString(msg.code, 48) && isPlainString(msg.message, 240) ? msg : null;
    case 'ping':
      return Number.isFinite(msg.at) ? msg : null;
    default:
      return null;
  }
}

export const CLIENT_MESSAGE_TYPES = Object.freeze([
  'join',
  'signal',
  'restart-request',
  'leave',
  'pong',
]);
